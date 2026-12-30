export const PROVIDER_IDS = ["codex", "claude", "dsh"] as const;
export type ProviderId = typeof PROVIDER_IDS[number];

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && PROVIDER_IDS.includes(value as ProviderId);
}

export type SessionOwnership = "managed" | "importable" | "observed";
export type Connectivity = "online" | "stale" | "offline";
export type Execution = "idle" | "starting" | "running" | "waiting" | "terminal";
export type Outcome = "none" | "success" | "cancelled" | "error";
export type Attention = "none" | "needs_user" | "needs_approval" | "blocked";
export type Delivery =
  | "draft"
  | "queued"
  | "dispatching"
  | "accepted"
  | "ambiguous"
  | "failed";

export type DisplayState = "running" | "needs_input" | "ready" | "blocked";

export interface SessionState {
  readonly hostId: string;
  readonly provider: ProviderId;
  readonly sessionId: string;
  readonly ownership: SessionOwnership;
  readonly connectivity: Connectivity;
  readonly execution: Execution;
  readonly outcome: Outcome;
  readonly attention: Attention;
  readonly delivery: Delivery;
  readonly updatedAt: string;
  /**
   * The local process backing this session, when the provider reports one.
   *
   * A Claude Code session carries no window handle, so the pid is the only
   * thread back to the application hosting it - which is what makes a
   * desktop-hosted session distinguishable from one in a terminal.
   */
  readonly localPid?: number;
}

export function projectDisplayState(state: SessionState): DisplayState {
  if (state.attention === "needs_user" || state.attention === "needs_approval") {
    return "needs_input";
  }
  if (state.attention === "blocked") {
    return "blocked";
  }
  if (state.execution === "starting" || state.execution === "running") {
    return "running";
  }
  return "ready";
}

export function canWriteSession(state: SessionState): boolean {
  return state.ownership === "managed" && state.connectivity === "online";
}

