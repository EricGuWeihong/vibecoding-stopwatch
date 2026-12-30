import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { ApprovalBroker } from "../../domain/approval-broker.ts";
import type { ApprovalRequest } from "../../domain/approval.ts";
import type { SessionState } from "../../domain/session.ts";
import type { WatchCommand } from "../../protocol/watch-command.ts";
import type { ProviderCommandAdapter } from "../../runtime/command-router.ts";
import { authenticatedCompanionExchange, deriveCompanionAuthKey } from "./companion-auth.ts";
import type { DshCompanionClientOptions } from "./companion-client.ts";
import { describeDshApproval } from "./approval-display.ts";

// Additive Companion 0.1.5 wire contract. No import/build/link into the live
// Desktop tree; protocol-2 voice/focus/clear/submit remain completely separate.
export interface DshApprovalObservation {
  observationId: string; requestId: string; sessionId: string; rendererId: string;
  generation: number; expiresAt: string; context: string;
}
export interface DshApprovalTransport {
  observe(sessionId: string): Promise<DshApprovalObservation | null>;
  respond(observation: DshApprovalObservation, commandId: string, decision: "allow" | "deny"): Promise<void>;
}
type Row = Record<string, unknown>;
const SESSION = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function row(value: unknown): value is Row { return !!value && typeof value === "object" && !Array.isArray(value); }
function scalar(value: unknown, max = 128): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= max && !/[\x00\r\n]/u.test(value);
}
function key(value: unknown): value is string { return scalar(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value); }
function signature(observation: DshApprovalObservation): string {
  return createHash("sha256").update(JSON.stringify([observation.sessionId, observation.requestId,
    observation.rendererId, observation.generation, observation.context])).digest("hex");
}

/** The plugin's signed answer while its `approvals` setting is off. A deliberate state, not a failure. */
export class DshApprovalsDisabledError extends Error {
  constructor() {
    super("DSH approvals are turned off in the companion plugin (approvals: false); answer them in DeepSeek Harness Desktop");
    this.name = "DshApprovalsDisabledError";
  }
}
export type DshApprovalsState = "unknown" | "enabled" | "disabled";
/** While the plugin reports approvals off, it is asked again this often (the setting changes only with a Desktop restart). */
const DISABLED_RECHECK_MS = 60_000;

export class DshApprovalClient implements DshApprovalTransport {
  readonly #port: number;
  /** HMAC key derived from the token; the token itself is not kept and never sent. */
  readonly #key: Buffer;
  constructor(options: DshCompanionClientOptions) {
    if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw new Error("Invalid DSH approval transport config");
    try { this.#key = deriveCompanionAuthKey(options.token); }
    catch { throw new Error("Invalid DSH approval transport config"); }
    this.#port = options.port;
  }
  async #exchange(path: string, body?: Row): Promise<Row> {
    const bytes = body ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
    if (bytes && bytes.length > 16 * 1024) throw new Error("DSH approval response is oversized");
    // Mutually authenticated: a decision is sent only to a server that proved
    // the token, and only a response that server signed is believed.
    const response = await authenticatedCompanionExchange({ port: this.#port, key: this.#key,
      method: body ? "POST" : "GET", path, timeoutMs: 2_500, maxResponseBytes: 16 * 1024, ...(bytes ? { body: bytes } : {}),
      messages: { timedOut: "DSH approval request timed out", oversized: "DSH approval response is oversized",
        aborted: "DSH approval response aborted" } });
    if (response.status !== 200) {
      // The body is authenticated, so the code can be believed.
      let code: unknown;
      try { const refusal: unknown = JSON.parse(response.body.toString("utf8")); code = row(refusal) && row(refusal.error) ? refusal.error.code : undefined; }
      catch { /* not a protocol error body */ }
      if (response.status === 403 && code === "APPROVALS_DISABLED") throw new DshApprovalsDisabledError();
      throw new Error(`DSH approvals unavailable (${response.status})`);
    }
    const raw = response.body;
    let result: unknown;
    try { result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
    catch { throw new Error("DSH approval returned invalid UTF-8/JSON"); }
    if (!row(result) || result.protocolVersion !== "2" || result.status !== "ok") throw new Error("DSH approval response is unconfirmed");
    return result;
  }
  async observe(sessionId: string): Promise<DshApprovalObservation | null> {
    if (!SESSION.test(sessionId)) throw new Error("Invalid DSH approval task");
    const result = await this.#exchange(`/v1/approvals?sessionId=${encodeURIComponent(sessionId)}`);
    if (result.sessionId !== sessionId || !Array.isArray(result.approvals) || result.approvals.length > 1) {
      throw new Error("DSH approval task confirmation mismatch");
    }
    if (!result.approvals.length) return null;
    const observation = result.approvals[0], now = Date.now();
    if (!row(observation) || observation.sessionId !== sessionId ||
        ![observation.observationId, observation.requestId, observation.rendererId].every(key) ||
        !Number.isSafeInteger(observation.generation) || Number(observation.generation) < 1 ||
        typeof observation.expiresAt !== "string" || Date.parse(observation.expiresAt) <= now ||
        Date.parse(observation.expiresAt) > now + 30_000 || !Number.isFinite(Date.parse(observation.expiresAt)) ||
        typeof observation.context !== "string" || !observation.context.length ||
        Buffer.byteLength(JSON.stringify(observation), "utf8") > 12_000) throw new Error("Invalid DSH approval observation");
    return observation as unknown as DshApprovalObservation;
  }
  async respond(observation: DshApprovalObservation, commandId: string, decision: "allow" | "deny"): Promise<void> {
    if (!key(commandId) || !["allow", "deny"].includes(decision)) throw new Error("Invalid DSH approval decision");
    const result = await this.#exchange("/v1/approvals/respond", { ...observation, protocolVersion: "2", commandId, decision });
    if (result.commandId !== commandId || result.sessionId !== observation.sessionId) throw new Error("DSH approval receipt identity mismatch");
  }
}

interface Pending { observation: DshApprovalObservation; approval: ApprovalRequest; signature: string; }
export class DshApprovalAdapter implements ProviderCommandAdapter {
  readonly provider = "dsh" as const;
  readonly supportsApprovalAll = false; // Only the SDK's explicit one-shot answer.
  readonly #pending = new Map<string, Pending>();
  readonly #attempted = new Set<string>();
  readonly #observing = new Set<string>();
  readonly #desired = new Set<string>();
  readonly #responding = new Set<string>();
  readonly #hostId: string; readonly #client: DshApprovalTransport; readonly #broker: ApprovalBroker;
  #timer: NodeJS.Timeout | null = null; #closed = false; #cursor = 0;
  #state: DshApprovalsState = "unknown"; #pausedUntil = 0;
  readonly #now: () => number;
  constructor(hostId: string, client: DshApprovalTransport, broker: ApprovalBroker, options: { readonly now?: () => number } = {}) {
    if (!scalar(hostId, 96)) throw new Error("Invalid DSH approval host");
    this.#hostId = hostId; this.#client = client; this.#broker = broker; this.#now = options.now ?? Date.now;
  }
  /** Whether the plugin relays approvals: "disabled" means its setting is off and the Watch shows no DSH approval. */
  get approvalsState(): DshApprovalsState { return this.#state; }
  /** One stderr line per change, so a deliberate setting is visible without a line per poll. */
  #setState(state: DshApprovalsState): void {
    if (state === this.#state) return;
    const first = this.#state === "unknown"; this.#state = state;
    if (state === "enabled" && first) return; // The normal case needs no announcement.
    try {
      process.stderr.write(`${JSON.stringify({ event: "vibecoding.dsh.approvals", state, message: state === "disabled"
        ? "The DSH companion plugin has approvals turned off (approvals: false). DSH tool approvals stay in Desktop and are not shown on the Watch."
        : "The DSH companion plugin relays approvals again." })}\n`);
    } catch { /* diagnostics only */ }
  }
  #disabled(): void {
    this.#setState("disabled"); this.#pausedUntil = this.#now() + DISABLED_RECHECK_MS;
    for (const id of [...this.#pending.keys()]) if (!this.#responding.has(id)) this.#drop(id);
  }
  start(): void {
    if (this.#closed || this.#timer) return;
    this.#timer = setInterval(() => this.#poll(), 1_000); this.#timer.unref();
  }
  syncSessions(sessions: readonly SessionState[]): void {
    this.#desired.clear();
    for (const session of sessions.filter((s) => s.hostId === this.#hostId && s.provider === "dsh" &&
      s.connectivity === "online").slice(0, 16)) this.#desired.add(session.sessionId);
    for (const [id, pending] of this.#pending) if (!this.#desired.has(pending.approval.sessionId) && !this.#responding.has(id)) this.#drop(id);
    this.#poll();
  }
  #poll(): void {
    if (this.#closed || this.#now() < this.#pausedUntil) return;
    const ids = [...this.#desired];
    for (let count = 0; count < Math.min(4, ids.length) && this.#observing.size < 4; count++) {
      const id = ids[this.#cursor++ % ids.length];
      if (!this.#observing.has(id)) void this.observeSession(id).catch(() => undefined);
    }
  }
  async observeSession(sessionId: string): Promise<void> {
    if (this.#closed || this.#observing.has(sessionId) || !SESSION.test(sessionId)) return;
    this.#observing.add(sessionId);
    try {
      const observation = await this.#client.observe(sessionId);
      this.#pausedUntil = 0; this.#setState("enabled");
      if (!this.#closed) this.#reconcile(sessionId, observation);
    } catch (error) {
      if (error instanceof DshApprovalsDisabledError) { this.#disabled(); return; }
      for (const [id, pending] of this.#pending) if (pending.approval.sessionId === sessionId && !this.#responding.has(id)) this.#drop(id);
    } finally { this.#observing.delete(sessionId); }
  }
  #project(observation: DshApprovalObservation): Pending | null {
    let context: unknown; try { context = JSON.parse(observation.context); } catch { return null; }
    if (!row(context) || context.applicationId !== "deepseek-harness-desktop" || context.providerId !== "dsh" ||
        context.sessionId !== observation.sessionId || context.requestId !== observation.requestId ||
        !scalar(context.toolName) || !scalar(context.callId) || typeof context.title !== "string" ||
        typeof context.cwd !== "string" || typeof context.arguments !== "string" ||
        !Number.isSafeInteger(context.turn) || !Number.isSafeInteger(context.step) || !Number.isSafeInteger(context.callSeq) ||
        !(context.reason === null || typeof context.reason === "string")) return null;
    const expected = new Set(["applicationId", "providerId", "sessionId", "title", "cwd", "requestId", "toolName", "callId",
      "reason", "displayReason", "turn", "step", "callSeq", "arguments"]);
    if (Object.keys(context).some((field) => !expected.has(field))) return null;
    // Show the intent ("执行命令 · 会话"), the operation itself (command,
    // path, URL) and every other argument. Arguments too long for the Watch's
    // 512-byte field are not offered for approval there at all (the session
    // still shows as waiting):
    // approving something the wearer could not read in full is not allowed.
    // The decision stays bound to the complete context through the signature,
    // which respondApproval re-checks before answering.
    const { title, detail, complete } = describeDshApproval({ toolName: context.toolName, arguments: context.arguments,
      sessionTitle: context.title });
    if (!complete || /\x00/u.test(detail) || /\x00/u.test(title)) return null;
    const hash = signature(observation), requestId = `dsh-desktop:${hash.slice(0, 48)}`;
    return { observation, signature: hash, approval: { requestId, provider: "dsh", hostId: this.#hostId,
      sessionId: observation.sessionId, turnId: `turn-${context.turn}`, itemId: context.callId,
      kind: "tool_use", title, detail, risk: "unknown",
      availableDecisions: ["approve_once", "reject"], createdAt: new Date().toISOString() } };
  }
  #reconcile(sessionId: string, observation: DshApprovalObservation | null): void {
    const next = observation ? this.#project(observation) : null;
    for (const [id, old] of this.#pending) if (old.approval.sessionId === sessionId &&
      id !== next?.approval.requestId && !this.#responding.has(id)) this.#drop(id);
    if (!next || this.#attempted.has(next.signature)) return;
    const old = this.#pending.get(next.approval.requestId);
    if (old) { old.observation = next.observation; return; }
    this.#pending.set(next.approval.requestId, next);
    void this.#broker.request(next.approval).catch(() => undefined).finally(() => {
      if (!this.#broker.list().some((p) => p.requestId === next.approval.requestId)) this.#pending.delete(next.approval.requestId);
    });
  }
  async respondApproval(command: Extract<WatchCommand, { action: "approval.respond" }>): Promise<void> {
    const pending = this.#pending.get(command.requestId);
    if (!pending || command.target.hostId !== this.#hostId || command.target.provider !== "dsh" ||
        command.target.sessionId !== pending.approval.sessionId || !pending.approval.availableDecisions.includes(command.decision) ||
        this.#responding.has(command.requestId)) throw new Error("DSH approval target is stale");
    let fresh: DshApprovalObservation | null;
    try { fresh = await this.#client.observe(pending.approval.sessionId); }
    catch (error) { if (error instanceof DshApprovalsDisabledError) this.#disabled(); throw error; }
    if (this.#closed) throw new Error("DSH approval adapter is closed");
    if (!this.#pending.has(command.requestId) || !fresh || signature(fresh) !== pending.signature || this.#responding.has(command.requestId) ||
        this.#attempted.has(pending.signature)) {
      this.#reconcile(pending.approval.sessionId, fresh); throw new Error("DSH approval changed before confirmation");
    }
    this.#responding.add(command.requestId); this.#attempted.add(pending.signature);
    if (this.#attempted.size > 128) this.#attempted.delete(this.#attempted.values().next().value!);
    try {
      await this.#client.respond(fresh, command.commandId, command.decision === "approve_once" ? "allow" : "deny");
      this.#broker.resolve(command.requestId, command.decision); this.#pending.delete(command.requestId);
    } catch (error) {
      this.#drop(command.requestId);
      if (error instanceof DshApprovalsDisabledError) this.#disabled();
      throw error;
    }
    finally { this.#responding.delete(command.requestId); }
  }
  async interruptTurn(): Promise<void> { throw new Error("DSH approval SDK does not expose a verified task interrupt"); }
  #drop(id: string): void { this.#pending.delete(id); this.#broker.cancel(id, "DSH approval withdrawn or unavailable"); }
  close(): void {
    this.#closed = true; if (this.#timer) clearInterval(this.#timer); this.#timer = null;
    for (const id of this.#pending.keys()) this.#drop(id);
  }
}
