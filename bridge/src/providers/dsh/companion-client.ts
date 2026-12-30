import { authenticatedCompanionExchange, deriveCompanionAuthKey, DshCompanionAuthError } from "./companion-auth.ts";

export const DSH_COMPANION_PROTOCOL_VERSION = "2" as const;
export const DSH_APPLICATION_ID = "deepseek-harness-desktop" as const;
export type DshCompanionOperation = "focus" | "draft" | "clear" | "submit";

export interface DshCompanionCommand {
  readonly protocolVersion: typeof DSH_COMPANION_PROTOCOL_VERSION;
  readonly commandId: string;
  readonly expiresAt: string;
  readonly operation: DshCompanionOperation;
  readonly sessionId: string;
  readonly text?: string;
}

export interface DshCompanionReceipt {
  readonly protocolVersion: typeof DSH_COMPANION_PROTOCOL_VERSION;
  readonly commandId: string;
  readonly requested: {
    readonly sessionId: string;
    readonly operation: DshCompanionOperation;
  };
  readonly actual: {
    readonly activeSessionId: string;
  };
  readonly status: "ok";
  readonly replayed: boolean;
}

export interface DshCompanionHealth {
  readonly protocolVersion: typeof DSH_COMPANION_PROTOCOL_VERSION;
  readonly status: "ready" | "degraded";
  readonly rendererConnected: boolean;
  readonly startedAt: string;
  readonly applicationId: typeof DSH_APPLICATION_ID;
  readonly snapshotFresh?: boolean;
  readonly lastSnapshotAt?: string | null;
  readonly snapshotAgeMs?: number | null;
  readonly snapshotErrorStage?: string;
  /** Companion 0.1.7+: display-only runtime report. Invalid values are dropped. */
  readonly runtimeVersion?: string | null;
  readonly baselineRuntime?: string;
  readonly capabilities?: DshCompanionCapabilities | null;
  /** Companion 0.1.8+: whether the plugin answers the approval endpoints (its `approvals` setting). */
  readonly approvalsEnabled?: boolean;
}

export type DshCompanionCapabilityState = "ok" | "missing" | "unobserved";
export interface DshCompanionCapabilities {
  readonly composer: DshCompanionCapabilityState;
  readonly approvals: DshCompanionCapabilityState;
  /** Companion 0.1.10+: whether a finished conversation can be marked read. */
  readonly markRead?: DshCompanionCapabilityState;
}

export type DshMarkReadResult = "ok" | "unsupported";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function optionalVersion(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && value.length <= 64 && VERSION_PATTERN.test(value) ? value : undefined;
}

function capabilityState(value: unknown): value is DshCompanionCapabilityState {
  return value === "ok" || value === "missing" || value === "unobserved";
}

function optionalCapabilities(value: unknown): DshCompanionCapabilities | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return capabilityState(record.composer) && capabilityState(record.approvals)
    ? { composer: record.composer, approvals: record.approvals,
        ...(capabilityState(record.markRead) ? { markRead: record.markRead } : {}) } : undefined;
}

let lastRuntimeReport = "";

/** One stderr line when the Desktop version changes or a capability goes missing.
 * ok/unobserved flips with every approval and view switch, so it is not logged. */
function reportRuntime(health: DshCompanionHealth): void {
  if (health.runtimeVersion === undefined && health.capabilities === undefined && health.approvalsEnabled === undefined) return;
  const capabilities = health.capabilities ?? null;
  const missing = capabilities === null ? []
    : (Object.keys(capabilities) as (keyof DshCompanionCapabilities)[]).filter((name) => capabilities[name] === "missing");
  const line = JSON.stringify({ event: "vibecoding.dsh.runtime", runtimeVersion: health.runtimeVersion ?? null,
    baselineRuntime: health.baselineRuntime ?? null, missingCapabilities: missing,
    ...(health.approvalsEnabled === undefined ? {} : { approvalsEnabled: health.approvalsEnabled }) });
  if (line === lastRuntimeReport) return;
  lastRuntimeReport = line;
  try { process.stderr.write(`${line}\n`); } catch { /* diagnostics only */ }
}

/** What a session is blocked on, per Companion >=0.1.8. Absent: not waiting. */
export type DshSessionWaiting = "approval" | "question" | "plan-review" | "input" | "reply";
const DSH_SESSION_WAITING: readonly DshSessionWaiting[] = ["approval", "question", "plan-review", "input", "reply"];

export function isDshSessionWaiting(value: unknown): value is DshSessionWaiting {
  return typeof value === "string" && DSH_SESSION_WAITING.includes(value as DshSessionWaiting);
}

export interface DshCompanionSessions {
  readonly protocolVersion: typeof DSH_COMPANION_PROTOCOL_VERSION;
  readonly applicationId: typeof DSH_APPLICATION_ID;
  readonly sampledAt: string;
  readonly ready: true;
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly title: string;
    readonly cwd: string;
    readonly updatedAt: string;
    readonly execution: "running" | "idle";
    /** Optional and lenient: an unknown value from a newer Companion is dropped, never fatal. */
    readonly waiting?: DshSessionWaiting;
  }[];
}

export interface DshCompanionClientOptions {
  readonly port: number;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

const SESSION_ID_PATTERN = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeScalar(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength &&
    !value.includes("\u0000") && !value.includes("\r") && !value.includes("\n");
}

function validateCommand(command: DshCompanionCommand): void {
  if (command.protocolVersion !== DSH_COMPANION_PROTOCOL_VERSION) throw new Error("Unsupported DSH Companion protocol version");
  if (!safeScalar(command.commandId, 128) || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(command.commandId)) {
    throw new Error("Invalid DSH Companion command ID");
  }
  if (!SESSION_ID_PATTERN.test(command.sessionId)) throw new Error("Invalid DSH Companion session ID");
  const expiresAt = Date.parse(command.expiresAt);
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 60_000) {
    throw new Error("Invalid or expired DSH Companion command deadline");
  }
  if (!["focus", "draft", "clear", "submit"].includes(command.operation)) throw new Error("Invalid DSH Companion operation");
  if (command.operation === "draft") {
    if (typeof command.text !== "string" || Buffer.byteLength(command.text, "utf8") > 64 * 1024) {
      throw new Error("Invalid DSH Companion draft text");
    }
    if (/[\uE100-\uE11D\uFFFC]/u.test(command.text)) throw new Error("Invalid DSH Companion draft text");
  } else if (command.text !== undefined) {
    throw new Error("DSH Companion text is only valid for draft operations");
  }
}

function parseReceipt(value: unknown, command: DshCompanionCommand): DshCompanionReceipt {
  if (typeof value !== "object" || value === null) throw new Error("DSH Companion returned an invalid receipt");
  const receipt = value as Record<string, unknown>;
  const requested = typeof receipt.requested === "object" && receipt.requested !== null
    ? receipt.requested as Record<string, unknown> : null;
  const actual = typeof receipt.actual === "object" && receipt.actual !== null
    ? receipt.actual as Record<string, unknown> : null;
  if (receipt.protocolVersion !== DSH_COMPANION_PROTOCOL_VERSION || receipt.commandId !== command.commandId ||
      requested?.operation !== command.operation || requested.sessionId !== command.sessionId ||
      actual?.activeSessionId !== command.sessionId || receipt.status !== "ok" ||
      typeof receipt.replayed !== "boolean") {
    throw new Error("DSH Companion target confirmation mismatch");
  }
  return receipt as unknown as DshCompanionReceipt;
}

export class DshCompanionClient {
  readonly #port: number;
  /** HMAC key derived from the token. The token itself is not kept and never sent. */
  readonly #key: Buffer;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;

  constructor(options: DshCompanionClientOptions) {
    if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
      throw new Error("DSH Companion port must be an unprivileged TCP port");
    }
    this.#key = deriveCompanionAuthKey(options.token);
    this.#port = options.port;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    this.#maxResponseBytes = options.maxResponseBytes ?? 64 * 1024;
    if (this.#timeoutMs < 100 || this.#timeoutMs > 60_000) throw new Error("Invalid DSH Companion timeout");
    if (this.#maxResponseBytes < 1_024 || this.#maxResponseBytes > 256 * 1024) throw new Error("Invalid DSH Companion response limit");
  }

  async execute(command: DshCompanionCommand): Promise<DshCompanionReceipt> {
    validateCommand(command);
    const body = Buffer.from(JSON.stringify(command), "utf8");
    const remainingMs = Date.parse(command.expiresAt) - Date.now();
    const timeoutMs = Math.max(1, Math.min(this.#timeoutMs, remainingMs));
    const response = await this.#exchange("POST", "/v1/command", timeoutMs, "DSH Companion command timed out", body);
    if (response.status !== 200) throw new Error(`DSH Companion rejected command (${response.status})`);
    const payload = response.body.toString("utf8");

    let receipt: unknown;
    try {
      receipt = JSON.parse(payload);
    } catch {
      throw new Error("DSH Companion returned invalid JSON");
    }
    return parseReceipt(receipt, command);
  }

  /** One mutually authenticated request; see companion-auth.ts for the protocol. */
  #exchange(method: "GET" | "POST", path: string, timeoutMs: number, timedOut: string, body?: Buffer) {
    return authenticatedCompanionExchange({ port: this.#port, key: this.#key, method, path, timeoutMs,
      maxResponseBytes: this.#maxResponseBytes, ...(body ? { body } : {}),
      messages: { timedOut, oversized: "DSH Companion response exceeds configured limit",
        aborted: "DSH Companion response aborted" } });
  }

  async health(): Promise<DshCompanionHealth> {
    const response = await this.#exchange("GET", "/v1/health", this.#timeoutMs, "DSH Companion health timed out");
    if (response.status !== 200 && response.status !== 503) {
      throw new Error(`DSH Companion health rejected (${response.status})`);
    }
    const payload = response.body.toString("utf8");

    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      throw new Error("DSH Companion health returned invalid JSON");
    }
    if (typeof value !== "object" || value === null) throw new Error("DSH Companion health returned an invalid response");
    const health = value as Record<string, unknown>;
    const freshnessPresent = typeof health.snapshotFresh === "boolean";
    if (health.applicationId !== DSH_APPLICATION_ID || health.protocolVersion !== DSH_COMPANION_PROTOCOL_VERSION ||
        (health.status !== "ready" && health.status !== "degraded") ||
        typeof health.rendererConnected !== "boolean" ||
        typeof health.startedAt !== "string" || !Number.isFinite(Date.parse(health.startedAt)) ||
        (freshnessPresent
          ? ((health.status === "ready") !== (health.rendererConnected && health.snapshotFresh === true))
          : ((health.status === "ready") !== health.rendererConnected)) ||
        (health.lastSnapshotAt !== undefined && health.lastSnapshotAt !== null &&
          (typeof health.lastSnapshotAt !== "string" || !Number.isFinite(Date.parse(health.lastSnapshotAt)))) ||
        (health.snapshotAgeMs !== undefined && health.snapshotAgeMs !== null &&
          (typeof health.snapshotAgeMs !== "number" || !Number.isFinite(health.snapshotAgeMs) ||
            health.snapshotAgeMs < 0)) ||
        (health.snapshotErrorStage !== undefined &&
          (typeof health.snapshotErrorStage !== "string" || health.snapshotErrorStage.length > 32))) {
      throw new Error("DSH Companion health returned an invalid response");
    }
    const { runtimeVersion, baselineRuntime, capabilities, approvalsEnabled, ...core } = health;
    const runtime = optionalVersion(runtimeVersion);
    const baseline = optionalVersion(baselineRuntime);
    const reported = optionalCapabilities(capabilities);
    const parsed = {
      ...core,
      ...(runtime === undefined ? {} : { runtimeVersion: runtime }),
      ...(typeof baseline === "string" ? { baselineRuntime: baseline } : {}),
      ...(reported === undefined ? {} : { capabilities: reported }),
      ...(typeof approvalsEnabled === "boolean" ? { approvalsEnabled } : {}),
    } as unknown as DshCompanionHealth;
    reportRuntime(parsed);
    return parsed;
  }

  async sessions(): Promise<DshCompanionSessions> {
    const response = await this.#exchange("GET", "/v1/sessions", this.#timeoutMs, "DSH Companion sessions timed out");
    if (response.status !== 200) throw new Error("Official Harness has no fresh session snapshot");
    const payload = response.body.toString("utf8");
    const value = JSON.parse(payload) as DshCompanionSessions;
    const sampledAt = value && typeof value.sampledAt === "string" ? Date.parse(value.sampledAt) : NaN;
    if (!value || value.protocolVersion !== DSH_COMPANION_PROTOCOL_VERSION || value.applicationId !== DSH_APPLICATION_ID ||
        value.ready !== true || !Number.isFinite(sampledAt) || sampledAt > Date.now() + 1_000 || Date.now() - sampledAt > 15_000 ||
        !Array.isArray(value.sessions) || value.sessions.length > 32) throw new Error("Invalid official Harness session snapshot");
    const seen = new Set<string>();
    for (const row of value.sessions) {
      if (!row || typeof row.sessionId !== "string" || !SESSION_ID_PATTERN.test(row.sessionId) || seen.has(row.sessionId) ||
          typeof row.title !== "string" || row.title.length > 512 || typeof row.cwd !== "string" || row.cwd.length > 4_096 ||
          typeof row.updatedAt !== "string" || !Number.isFinite(Date.parse(row.updatedAt)) ||
          (row.execution !== "running" && row.execution !== "idle")) throw new Error("Invalid official Harness session row");
      seen.add(row.sessionId);
    }
    // `waiting` is additive: older Companions omit it and a newer one may add a
    // reason this Bridge does not know. Neither may cost the whole session list.
    return { ...value, sessions: value.sessions.map((row) => {
      const { waiting, ...rest } = row as typeof row & { waiting?: unknown };
      return isDshSessionWaiting(waiting) ? { ...rest, waiting } : rest;
    }) };
  }

  /**
   * Marks a finished conversation read in Desktop (POST /v1/sessions/read).
   * "unsupported": a Companion older than 0.1.10 (no route, 404) or a Desktop
   * whose internals no longer match (501). Anything else unexpected throws.
   */
  async markRead(sessionId: string, commandId: string): Promise<DshMarkReadResult> {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid DSH Companion session ID");
    if (!safeScalar(commandId, 128) || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(commandId)) {
      throw new Error("Invalid DSH Companion command ID");
    }
    const body = Buffer.from(JSON.stringify({ protocolVersion: DSH_COMPANION_PROTOCOL_VERSION, commandId, sessionId }), "utf8");
    // Mutually authenticated like every other request: only a server that
    // proved the token gets it, and only a response it signed is believed.
    let response: Awaited<ReturnType<typeof authenticatedCompanionExchange>>;
    try {
      response = await this.#exchange("POST", "/v1/sessions/read", Math.min(this.#timeoutMs, 2_500),
        "DSH Companion mark-read timed out", body);
    } catch (error) {
      // A Companion without the route answers 404 before it checks the
      // authentication, so that answer is unsigned.
      if (error instanceof DshCompanionAuthError && error.failure === "response_unverified" && error.httpStatus === 404) {
        return "unsupported";
      }
      throw error;
    }
    const statusCode = response.status;
    const payload = response.body.toString("utf8");
    if (statusCode === 404 || statusCode === 501) return "unsupported";
    let value: unknown = null;
    try { value = JSON.parse(payload); } catch { value = null; }
    const result = value && typeof value === "object" ? value as Record<string, unknown> : null;
    if (statusCode !== 200 || result?.protocolVersion !== DSH_COMPANION_PROTOCOL_VERSION ||
        result.status !== "ok" || result.sessionId !== sessionId || result.commandId !== commandId) {
      throw new Error(`DSH Companion mark-read failed (${statusCode})`);
    }
    return "ok";
  }
}
