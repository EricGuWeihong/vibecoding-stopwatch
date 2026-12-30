import type { ProviderId, SessionState } from "../domain/session.ts";
import type { WatchCommand } from "../protocol/watch-command.ts";

export type DesktopFocusCommand = Extract<WatchCommand, { readonly action: "desktop.session.focus" }>;

export type DesktopFocusResult =
  | { readonly status: "focused"; readonly app?: string }
  /**
   * The session's application was brought forward, but the conversation inside
   * it was not switched - no published entry point addresses one. Reported
   * distinctly so the Watch can say what actually happened.
   */
  | { readonly status: "app_focused"; readonly app: string }
  | { readonly status: "wrong_host" }
  | { readonly status: "unknown_session" }
  | { readonly status: "offline_session" }
  | { readonly status: "unsupported"; readonly reason: string }
  | { readonly status: "failed"; readonly reason: string };

export interface DesktopSessionFocusAdapter {
  readonly provider: DesktopFocusCommand["target"]["provider"];
  focus(session: SessionState): Promise<DesktopFocusResult>;
}

/**
 * Resolves the conversation named by Voice without silently changing identity.
 * An explicit Watch selection is exact: if it disappeared or went offline,
 * delivery must fail instead of falling through to another recent task. Only a
 * targetless request may use the provider's newest available conversation.
 */
export function selectDesktopConversation(
  sessions: readonly SessionState[],
  provider: ProviderId,
  hostId: string,
  conversationId?: string,
): SessionState | null {
  const available = sessions.filter((session) => session.provider === provider &&
    session.hostId === hostId && session.connectivity !== "offline");
  if (conversationId !== undefined) {
    return available.find((session) => session.sessionId === conversationId) ?? null;
  }
  return available.reduce<SessionState | null>((best, session) =>
    best === null || session.updatedAt > best.updatedAt ? session : best, null);
}

/**
 * Makes desktop focus deterministic when Watch taps and Voice preparation
 * overlap. Windows activation is asynchronous: without one shared queue, a
 * slow older DSH navigation can finish after a newer Codex request and steal
 * the foreground back. Requests that have not started yet are superseded; an
 * operation already inside Windows is allowed to finish, then the newest
 * request runs last and therefore owns the final foreground.
 */
export function coordinateDesktopFocusAdapters(
  adapters: readonly DesktopSessionFocusAdapter[],
): readonly DesktopSessionFocusAdapter[] {
  let generation = 0;
  let tail: Promise<void> = Promise.resolve();
  const pending = new Map<string, {
    generation: number;
    promise: Promise<DesktopFocusResult> | null;
  }>();
  return adapters.map((adapter) => ({
    provider: adapter.provider,
    focus(session: SessionState): Promise<DesktopFocusResult> {
      const key = JSON.stringify([adapter.provider, session.hostId, session.sessionId]);
      const duplicate = pending.get(key);
      if (duplicate?.promise) {
        // The newest request still owns the final foreground, but an identical
        // request shares the in-flight navigation instead of superseding it and
        // making Voice treat a successful focus as failure.
        duplicate.generation = ++generation;
        return duplicate.promise;
      }
      const entry = {
        generation: ++generation,
        promise: null as Promise<DesktopFocusResult> | null,
      };
      const attempt = tail.then(async () => {
        if (entry.generation !== generation) {
          return { status: "failed", reason: "Desktop focus request was superseded" } as const;
        }
        const result = await adapter.focus(session);
        // An operation already inside Windows cannot be cancelled, but a newer
        // task may have been selected while it was awaiting the OS. Never let
        // that stale completion repopulate the conversation cache.
        if (entry.generation !== generation) {
          return { status: "failed", reason: "Desktop focus request was superseded" } as const;
        }
        return result;
      });
      entry.promise = attempt;
      pending.set(key, entry);
      attempt.then(() => {
        if (pending.get(key) === entry) pending.delete(key);
      }, () => {
        if (pending.get(key) === entry) pending.delete(key);
      });
      tail = attempt.then(() => undefined, () => undefined);
      return attempt;
    },
  }));
}

export interface DesktopSessionFocusRouterOptions {
  readonly localHostId: string;
  readonly sessions: readonly SessionState[];
  readonly adapters?: readonly DesktopSessionFocusAdapter[];
}

function sameSession(session: SessionState, command: DesktopFocusCommand): boolean {
  return (
    session.hostId === command.target.hostId &&
    session.provider === command.target.provider &&
    session.sessionId === command.target.sessionId
  );
}

/**
 * Routes only to an explicit, online local session. Platform-specific window or
 * terminal control lives behind an injected adapter so the Bridge never guesses a
 * window title, screen coordinate, or undocumented URL scheme.
 *
 * Write ownership is deliberately not required. Focus navigates the desktop
 * rather than writing to the session, and provider discovery reports only
 * observed and importable sessions - so demanding `managed` here kept every
 * Watch tap from ever reaching an adapter.
 */
export async function routeDesktopSessionFocus(
  command: DesktopFocusCommand,
  options: DesktopSessionFocusRouterOptions,
): Promise<DesktopFocusResult> {
  if (command.target.hostId !== options.localHostId) return { status: "wrong_host" };

  const session = options.sessions.find((candidate) => sameSession(candidate, command));
  if (!session) return { status: "unknown_session" };
  // Only a session that is genuinely gone is refused. `stale` means the provider
  // is not currently holding the conversation open - Codex reports it for every
  // thread no App Server has loaded - but a conversation does not have to be
  // live to be navigated to, and refusing it left nothing focusable at all.
  if (session.connectivity === "offline") return { status: "offline_session" };

  const adapter = options.adapters?.find((candidate) => candidate.provider === session.provider);
  if (!adapter) {
    return {
      status: "unsupported",
      reason: `No documented ${session.provider} desktop focus adapter is configured on this host.`,
    };
  }

  try {
    return await adapter.focus(session);
  } catch (error) {
    return {
      status: "failed",
      reason: error instanceof Error ? error.message : "Desktop focus adapter failed.",
    };
  }
}
