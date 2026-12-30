import { createHash } from "node:crypto";

import { ApprovalBroker } from "../../domain/approval-broker.ts";
import type { ApprovalDecision, ApprovalRequest } from "../../domain/approval.ts";
import type { SessionState } from "../../domain/session.ts";
import type { WatchCommand } from "../../protocol/watch-command.ts";
import type { ProviderCommandAdapter } from "../../runtime/command-router.ts";
import { toCodexDecision } from "./app-server-approval.ts";

type RecordValue = Record<string, unknown>;
export interface DesktopApprovalIpc {
  request(method: string, params: RecordValue, options?: {
    targetClientId?: string; timeoutMs?: number; version?: number;
  }): Promise<RecordValue>;
  broadcast(method: string, params: RecordValue, version: number,
    targetClientIds?: readonly string[]): void | Promise<void>;
  subscribe(handler: (event: RecordValue) => void): () => void;
  onClose(handler: () => void): () => void;
}

interface ObservedThread {
  owner: string;
  revision: number;
  state: RecordValue | null;
  requestsOnly: boolean;
}
interface PendingDesktopApproval {
  approval: ApprovalRequest;
  request: RecordValue;
  owner: string;
  fingerprint: string;
}

function record(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= limit && !/[\x00\r\n]/u.test(value);
}
function identity(value: unknown): value is string {
  return text(value, 128) && /^[A-Za-z0-9:_-]+$/u.test(value);
}
function rpcRequestId(value: unknown): boolean {
  // Native App Server IDs are string | number. Preserve their original type
  // through the follower RPC: the Desktop matches requests with strict equality.
  return identity(value) || typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function fingerprint(request: RecordValue): string {
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

/** Apply bounded JSON patches to verified IPC state, never to live app storage. */
export function patchDesktopThread(state: RecordValue, patches: unknown): RecordValue {
  if (!Array.isArray(patches) || patches.length > 512) throw new Error("Invalid Desktop state patches");
  const next = structuredClone(state);
  for (const patch of patches) {
    if (!record(patch) || !["add", "replace", "remove"].includes(String(patch.op)) ||
        !(typeof patch.path === "string" && patch.path.startsWith("/") ||
          Array.isArray(patch.path) && patch.path.length > 0 &&
          patch.path.every((key) => typeof key === "string" || Number.isSafeInteger(key)))) throw new Error("Invalid Desktop patch");
    const parts = typeof patch.path === "string"
      ? patch.path.slice(1).split("/").map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"))
      : (patch.path as (string | number)[]).map(String);
    if (parts.length > 32 || parts.some((key) => ["__proto__", "prototype", "constructor"].includes(key))) {
      throw new Error("Unsafe Desktop patch path");
    }
    let parent: unknown = next;
    for (const key of parts.slice(0, -1)) {
      if (!record(parent) && !Array.isArray(parent)) throw new Error("Desktop patch parent missing");
      parent = (parent as RecordValue)[key];
    }
    const key = parts.at(-1)!;
    if (Array.isArray(parent)) {
      const index = key === "-" && patch.op === "add" ? parent.length : Number(key);
      if (!Number.isInteger(index) || index < 0 || index > parent.length ||
          (patch.op !== "add" && index >= parent.length)) throw new Error("Invalid Desktop patch index");
      if (patch.op === "add") parent.splice(index, 0, structuredClone(patch.value));
      else if (patch.op === "remove") parent.splice(index, 1);
      else parent[index] = structuredClone(patch.value);
    } else if (record(parent)) {
      if (patch.op !== "add" && !Object.hasOwn(parent, key)) throw new Error("Desktop patch field missing");
      if (patch.op === "remove") delete parent[key];
      else parent[key] = structuredClone(patch.value);
    } else throw new Error("Desktop patch parent missing");
  }
  return next;
}

/** Desktop's owner/follower protocol, not a separately resumed CLI turn. */
export class CodexDesktopApprovalProvider implements ProviderCommandAdapter {
  readonly provider = "codex" as const;
  readonly supportsApprovalAll = true;
  readonly #hostId: string;
  readonly #ipc: DesktopApprovalIpc;
  readonly #broker: ApprovalBroker;
  readonly #confirmationTimeoutMs: number;
  readonly #threads = new Map<string, ObservedThread>();
  readonly #pending = new Map<string, PendingDesktopApproval>();
  readonly #resolved = new Set<string>();
  readonly #watching = new Set<string>();
  readonly #confirmers = new Map<string, Set<() => void>>();
  readonly #unsubscribe: (() => void)[];
  #closed = false;
  #generation = 0;
  #responding = new Set<string>();

  constructor(hostId: string, ipc: DesktopApprovalIpc, broker: ApprovalBroker,
    options: { confirmationTimeoutMs?: number } = {}) {
    if (!text(hostId, 96)) throw new Error("Invalid Desktop host");
    const timeout = options.confirmationTimeoutMs ?? 2_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 10_000) {
      throw new Error("Invalid Desktop approval confirmation timeout");
    }
    this.#confirmationTimeoutMs = timeout;
    this.#hostId = hostId; this.#ipc = ipc; this.#broker = broker;
    this.#unsubscribe = [ipc.subscribe((event) => this.#observe(event)), ipc.onClose(() => this.#reset())];
  }

  ownsRequest(requestId: string): boolean { return this.#pending.has(requestId); }
  observationDiagnostics(): { threads: number; requestsOnlyThreads: number; cachedBytes: number; pending: number } {
    return { threads: this.#threads.size, requestsOnlyThreads: [...this.#threads.values()].filter((thread) => thread.requestsOnly).length,
      cachedBytes: [...this.#threads.values()].reduce((bytes, thread) => bytes +
        (thread.state ? Buffer.byteLength(JSON.stringify(thread.state), "utf8") : 0), 0), pending: this.#pending.size };
  }
  hasPendingTurn(sessionId: string, turnId: string): boolean {
    return [...this.#pending.values()].some((pending) => pending.approval.sessionId === sessionId &&
      pending.approval.turnId === turnId);
  }
  projectOwnership(sessions: readonly SessionState[]): readonly SessionState[] {
    return sessions.map((session) => session.provider === "codex" &&
      [...this.#pending.values()].some((pending) => pending.approval.sessionId === session.sessionId)
      ? { ...session, ownership: "managed" as const } : session);
  }

  /** Catalog observation is detached from voice preparation and desktop focus. */
  syncSessions(sessions: readonly SessionState[]): void {
    const visible = sessions.filter((session) => session.provider === "codex" &&
      session.hostId === this.#hostId && session.connectivity === "online").slice(0, 16);
    for (const [id, thread] of this.#threads) {
      if (!visible.some((session) => session.sessionId === id) &&
          ![...this.#pending.values()].some((pending) => pending.approval.sessionId === id)) {
        void this.#following(id, thread.owner, false).catch(() => undefined);
        this.#forget(id);
      }
    }
    for (const session of visible) {
      void this.watchSession(session.sessionId).catch(() => undefined);
    }
  }

  async watchSession(sessionId: string): Promise<void> {
    if (this.#closed || !identity(sessionId) || this.#watching.has(sessionId) || this.#threads.has(sessionId)) return;
    if (this.#threads.size + this.#watching.size >= 16) return;
    this.#watching.add(sessionId);
    const generation = this.#generation;
    try {
      const owner = await this.#owner(sessionId);
      if (this.#closed || generation !== this.#generation) return;
      this.#threads.set(sessionId, { owner, revision: -1, state: null, requestsOnly: false });
      try { await this.#following(sessionId, owner, true); }
      catch (error) { this.#forget(sessionId); throw error; }
    } finally { this.#watching.delete(sessionId); }
  }

  async #owner(sessionId: string): Promise<string> {
    const response = await this.#ipc.request("thread-owner-discovery", {
      hostId: "local", conversationId: sessionId,
    }, { version: 1 });
    if (response.resultType !== "success" || typeof response.handledByClientId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(response.handledByClientId)) {
      throw new Error("Task has no verified Desktop coordination owner");
    }
    return response.handledByClientId;
  }

  async #following(sessionId: string, owner: string, following: boolean): Promise<void> {
    await this.#ipc.broadcast("thread-stream-following-changed", {
      conversationId: sessionId, hostId: "local", following,
    }, 1, [owner]);
  }

  #observe(event: RecordValue): void {
    if (this.#closed || event.type !== "broadcast") return;
    if (event.method === "client-status-changed" && record(event.params) && event.params.status === "disconnected") {
      for (const [id, thread] of this.#threads) if (thread.owner === event.params.clientId) this.#forget(id);
      return;
    }
    if (event.method !== "thread-stream-state-changed" || event.version !== 11 || !record(event.params)) return;
    const params = event.params;
    if (params.hostId !== "local" || !identity(params.conversationId) || !record(params.change)) return;
    const id = params.conversationId, thread = this.#threads.get(id), change = params.change;
    if (!thread || thread.owner !== event.sourceClientId || !Number.isSafeInteger(change.revision)) return;
    try {
      if (change.type === "snapshot" && record(change.conversationState)) {
        if (Number(change.revision) < thread.revision) throw new Error("Outdated Desktop snapshot");
        const source = change.conversationState;
        thread.requestsOnly = Buffer.byteLength(JSON.stringify(source), "utf8") > 1024 * 1024;
        // A real long Desktop conversation is several MiB. Do not retain its
        // transcript just to review a command, or refuse its whole approval queue.
        // File approvals still require complete correlated item context; this
        // reduced mode deliberately offers no file approval based on partial data.
        const selected = thread.requestsOnly ? { requests: source.requests, turns: [] } : source;
        if (!Array.isArray(selected.requests) || Buffer.byteLength(JSON.stringify(selected), "utf8") > 1024 * 1024) {
          throw new Error("Desktop approval observation exceeds its memory bound");
        }
        thread.state = structuredClone(selected);
      } else if (change.type === "patches" && thread.state && change.baseRevision === thread.revision &&
                 Number(change.revision) > thread.revision) {
        let patches = change.patches;
        if (thread.requestsOnly) {
          if (!Array.isArray(patches) || patches.length > 512) throw new Error("Invalid Desktop request patches");
          patches = patches.filter((patch) => {
            if (!record(patch) || !["add", "replace", "remove"].includes(String(patch.op)) ||
                !(Array.isArray(patch.path) && patch.path.length > 0 ||
                  typeof patch.path === "string" && patch.path.startsWith("/"))) throw new Error("Invalid Desktop patch");
            return Array.isArray(patch.path) ? patch.path[0] === "requests" :
              patch.path === "/requests" || patch.path.startsWith("/requests/");
          });
        }
        thread.state = patchDesktopThread(thread.state, patches);
      } else throw new Error("Desktop state revision gap");
      // Full renderer state is temporary, bounded and never logged or persisted.
      // Refuse an oversized conversation instead of expanding Bridge RAM without limit.
      if (Buffer.byteLength(JSON.stringify(thread.state), "utf8") > 1024 * 1024) {
        throw new Error("Desktop observation state exceeds its memory bound");
      }
      thread.revision = Number(change.revision);
      this.#reconcile(id, thread);
      if (change.type === "snapshot") for (const notify of this.#confirmers.get(id) ?? []) notify();
    } catch { this.#forget(id); }
  }

  #toApproval(id: string, owner: string, request: RecordValue, state: RecordValue): PendingDesktopApproval | null {
    if (!rpcRequestId(request.id) || !record(request.params)) return null;
    const params = request.params;
    if (params.threadId !== id || !identity(params.turnId) || !identity(params.itemId)) return null;
    let detail: string, kind: ApprovalRequest["kind"], title: string;
    if (request.method === "item/commandExecution/requestApproval") {
      // Never replace a command with a vague reason or silently truncate it.
      if (typeof params.command !== "string" || !params.command.trim()) return null;
      kind = "command_execution"; title = "Codex Desktop command approval";
      const operation: RecordValue = { cwd: typeof params.cwd === "string" ? params.cwd : null, command: params.command };
      if (params.networkApprovalContext != null) {
        if (!record(params.networkApprovalContext)) return null;
        const network = params.networkApprovalContext;
        if (!text(network.host, 253) || !text(network.protocol, 16)) return null;
        kind = "network_access"; title = "Codex Desktop network approval";
        operation.network = network;
      }
      // Literal whitespace in a shell command is meaningful; encode it instead
      // of letting the legacy free-text projection fold it into another command.
      detail = JSON.stringify(operation).replace(/ {2,}/gu, (spaces) => "\\u0020".repeat(spaces.length));
    } else if (request.method === "item/fileChange/requestApproval") {
      const turns = Array.isArray(state.turns) ? state.turns : [];
      const turn = turns.find((turn) => record(turn) && turn.turnId === params.turnId);
      const items = record(turn) && Array.isArray(turn.items) ? turn.items : [];
      const item = items.find((item) => record(item) && item.id === params.itemId && item.type === "fileChange");
      if (!record(item) || !Array.isArray(item.changes) || item.changes.length === 0) return null;
      kind = "file_change"; title = "Codex Desktop file change approval";
      detail = JSON.stringify(item.changes);
    } else return null;
    if (Buffer.byteLength(detail, "utf8") > 512 || /\x00/u.test(detail)) return null;
    const choices: ApprovalDecision[] = [];
    const mapping: Record<string, ApprovalDecision> = {
      accept: "approve_once", acceptForSession: "approve_for_session", decline: "reject", cancel: "cancel",
    };
    for (const raw of Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "decline", "cancel"]) {
      if (typeof raw === "string" && mapping[raw] && !choices.includes(mapping[raw])) choices.push(mapping[raw]);
    }
    if (!choices.includes("approve_once") || !choices.includes("reject")) return null;
    const hash = fingerprint({ request, detail });
    const requestId = `codex-desktop:${createHash("sha256").update(owner + ":" + id + ":" + hash).digest("hex").slice(0, 48)}`;
    return { owner, request: structuredClone(request), fingerprint: hash, approval: {
      requestId, provider: "codex", hostId: this.#hostId, sessionId: id, turnId: params.turnId,
      itemId: params.itemId, kind, title, detail, risk: "unknown", availableDecisions: choices,
      createdAt: new Date().toISOString(),
    } };
  }

  #reconcile(id: string, thread: ObservedThread): void {
    if (!thread.state || !Array.isArray(thread.state.requests)) throw new Error("Desktop request list missing");
    const current = new Map<string, PendingDesktopApproval>();
    for (const raw of thread.state.requests.slice(0, 16)) {
      if (!record(raw)) continue;
      const candidate = this.#toApproval(id, thread.owner, raw, thread.state);
      if (candidate) current.set(candidate.approval.requestId, candidate);
    }
    for (const [requestId, pending] of this.#pending) {
      if (pending.approval.sessionId === id && !current.has(requestId) && !this.#responding.has(requestId)) {
        this.#pending.delete(requestId); this.#broker.cancel(requestId, "Desktop approval disappeared");
      }
    }
    for (const [requestId, pending] of current) {
      if (this.#pending.has(requestId) || this.#resolved.has(requestId)) continue;
      this.#pending.set(requestId, pending);
      void this.#broker.request(pending.approval).catch(() => undefined).finally(() => {
        if (!this.#broker.list().some((request) => request.requestId === requestId)) this.#pending.delete(requestId);
      });
    }
  }

  async #freshSnapshot(pending: PendingDesktopApproval): Promise<ObservedThread> {
    const id = pending.approval.sessionId;
    if (await this.#owner(id) !== pending.owner) throw new Error("Desktop task owner changed");
    let timer: NodeJS.Timeout | undefined;
    let notify: () => void = () => {};
    const fresh = new Promise<void>((resolve, reject) => {
      notify = resolve;
      timer = setTimeout(() => reject(new Error("Desktop approval confirmation timed out")), this.#confirmationTimeoutMs);
      const waiters = this.#confirmers.get(id) ?? new Set();
      waiters.add(notify); this.#confirmers.set(id, waiters);
    });
    fresh.catch(() => undefined);
    try {
      await this.#following(id, pending.owner, false);
      await this.#following(id, pending.owner, true);
      await fresh;
      const thread = this.#threads.get(id);
      if (!thread?.state || thread.owner !== pending.owner) throw new Error("Desktop approval stream changed");
      return thread;
    } finally {
      clearTimeout(timer); this.#confirmers.get(id)?.delete(notify);
    }
  }

  async #confirm(pending: PendingDesktopApproval): Promise<void> {
    await this.#freshSnapshot(pending);
    const now = this.#pending.get(pending.approval.requestId);
    if (!now || now.owner !== pending.owner || now.fingerprint !== pending.fingerprint) {
      throw new Error("Desktop approval changed before confirmation");
    }
  }

  #rememberResolved(requestId: string): void {
    this.#resolved.add(requestId);
    if (this.#resolved.size > 128) this.#resolved.delete(this.#resolved.values().next().value!);
  }

  async respondApproval(command: Extract<WatchCommand, { action: "approval.respond" }>): Promise<void> {
    const pending = this.#pending.get(command.requestId);
    if (!pending || pending.approval.hostId !== command.target.hostId || command.target.provider !== "codex" ||
        pending.approval.sessionId !== command.target.sessionId || !pending.approval.availableDecisions.includes(command.decision) ||
        this.#responding.has(command.requestId)) throw new Error("Desktop approval target is stale or already responding");
    await this.#confirm(pending);
    if (this.#responding.has(command.requestId) || !this.#pending.has(command.requestId)) throw new Error("Desktop approval changed");
    this.#responding.add(command.requestId);
    let definiteRejection = false;
    try {
      const method = pending.request.method === "item/fileChange/requestApproval"
        ? "thread-follower-file-approval-decision" : "thread-follower-command-approval-decision";
      const reply = await this.#ipc.request(method, {
        conversationId: pending.approval.sessionId, requestId: pending.request.id, decision: toCodexDecision(command.decision),
      }, { targetClientId: pending.owner, version: 1 });
      if (reply.resultType !== "success" || reply.handledByClientId !== pending.owner ||
          !record(reply.result) || reply.result.ok !== true) {
        definiteRejection = reply.resultType === "error";
        throw new Error("Desktop did not confirm approval");
      }
      // IPC delivery is not completion. Require the exact request to have left a
      // newly sampled owner state, including when removal arrived before reply.
      const thread = await this.#freshSnapshot(pending);
      if (!Array.isArray(thread.state?.requests) || thread.state.requests.some((raw) =>
          record(raw) && raw.id === pending.request.id)) {
        throw new Error("Desktop approval outcome is not confirmed; check desktop");
      }
      this.#rememberResolved(command.requestId);
      this.#broker.resolve(command.requestId, command.decision); this.#pending.delete(command.requestId);
    } catch (error) {
      // An uncertain write must never be replayed, even after manual retry or
      // reconnect. Leave the real Desktop prompt for the user to inspect.
      if (!definiteRejection) {
        this.#rememberResolved(command.requestId);
        this.#pending.delete(command.requestId);
        this.#broker.cancel(command.requestId, "Desktop approval outcome unknown; check desktop");
      }
      throw error;
    } finally { this.#responding.delete(command.requestId); }
  }

  async interruptTurn(command: Extract<WatchCommand, { action: "turn.interrupt" }>): Promise<void> {
    const pending = [...this.#pending.values()].find((pending) => pending.approval.hostId === command.target.hostId &&
      pending.approval.sessionId === command.target.sessionId && pending.approval.turnId === command.turnId);
    if (!pending) throw new Error("No exact pending Desktop approval to interrupt");
    await this.respondApproval({ ...command, action: "approval.respond", requestId: pending.approval.requestId, decision: "cancel" });
  }

  #forget(id: string): void {
    this.#threads.delete(id);
    for (const [requestId, pending] of this.#pending) if (pending.approval.sessionId === id) {
      this.#pending.delete(requestId); this.#broker.cancel(requestId, "Desktop approval stream disconnected");
    }
  }
  #reset(): void { this.#generation++; for (const id of this.#threads.keys()) this.#forget(id); }
  close(): void {
    this.#closed = true;
    for (const [id, thread] of this.#threads) void this.#following(id, thread.owner, false).catch(() => undefined);
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    this.#reset();
  }
}

/** Keep Desktop request IDs out of the legacy stdio broker-only responder. */
export function composeCodexApprovalProviders(
  desktop: CodexDesktopApprovalProvider,
  native: ProviderCommandAdapter | null,
): ProviderCommandAdapter {
  return {
    provider: "codex", supportsApprovalAll: true,
    projectOwnership: (sessions) => desktop.projectOwnership(native?.projectOwnership?.(sessions) ?? sessions),
    respondApproval: async (command) => {
      if (command.requestId.startsWith("codex-desktop:")) return await desktop.respondApproval(command);
      if (!command.requestId.startsWith("codex:") || !native) throw new Error("Codex approval source unavailable");
      await native.respondApproval(command);
    },
    interruptTurn: async (command) => {
      if (desktop.hasPendingTurn(command.target.sessionId, command.turnId)) return await desktop.interruptTurn(command);
      if (!native) throw new Error("Codex interrupt source unavailable");
      await native.interruptTurn(command);
    },
  };
}
