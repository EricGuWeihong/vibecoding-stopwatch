import { routeDesktopSessionFocus, type DesktopSessionFocusAdapter } from "../desktop/session-focus.ts";
import type { ApprovalDecision, ApprovalRequest } from "../domain/approval.ts";
import { canWriteSession, type ProviderId, type SessionState } from "../domain/session.ts";
import type { WatchCommand } from "../protocol/watch-command.ts";
import type { WatchCommandResult, WatchExchangeContext } from "../service/watch-exchange-service.ts";

export interface ProviderCommandAdapter {
  readonly provider: ProviderId;
  readonly supportsApprovalAll: boolean;
  projectOwnership?(sessions: readonly SessionState[]): readonly SessionState[];
  respondApproval(command: Extract<WatchCommand, { readonly action: "approval.respond" }>): Promise<void>;
  interruptTurn(command: Extract<WatchCommand, { readonly action: "turn.interrupt" }>): Promise<void>;
  revokeSessionApproval?(command: Extract<WatchCommand, { readonly action: "approval_all.revoke" }>): Promise<void>;
}

export interface RuntimeCommandRouterOptions {
  readonly localHostId: string;
  readonly controllerWatchSessionId: string | null;
  readonly controllerLeaseEpoch: number;
  readonly getSessions: () => readonly SessionState[];
  readonly getPendingApproval?: () => ApprovalRequest | null;
  readonly focusAdapters?: readonly DesktopSessionFocusAdapter[];
  /**
   * Which application a focus actually brought forward. Dictation follows this
   * rather than the provider name: a Claude session running in a terminal is
   * hosted by the terminal, and addressing Claude Desktop by name would paste
   * into an application the wearer is not looking at.
   */
  readonly onApplicationFocused?: (provider: ProviderId, app: string) => void;
  readonly onConversationFocused?: (provider: ProviderId, sessionId: string) => void;
  readonly isConversationFocused?: (provider: ProviderId, sessionId: string) => boolean;
  /** Discards a previously focused application before a new navigation attempt. */
  readonly onApplicationFocusInvalidated?: (provider: ProviderId) => void;
  /** Clears or submits the desktop field a dictation was delivered into. */
  readonly desktopInput?: {
    readonly clear: (command: Extract<WatchCommand, { readonly action: "desktop.input.clear" }>) => Promise<unknown>;
    readonly submit: (command: Extract<WatchCommand, { readonly action: "desktop.input.submit" }>) => Promise<unknown>;
  };
  readonly providerAdapters?: readonly ProviderCommandAdapter[];
  readonly onApprovalResolved?: (approval: ApprovalRequest, decision: ApprovalDecision) => void;
  /** Answers the snapshot's DSH `question`; absent means the Bridge cannot. */
  readonly questionAnswerer?: {
    readonly answerQuestion: (command: Extract<WatchCommand, { readonly action: "question.answer" }>) =>
      Promise<WatchCommandResult>;
  };
  /** Clears a finished run ("COMPLETED") the wearer dismissed; absent means unsupported. */
  readonly noticeReader?: {
    readonly markRead: (command: Extract<WatchCommand, { readonly action: "notice.read" }>) =>
      Promise<WatchCommandResult>;
  };
}

function sameSession(session: SessionState, command: WatchCommand): boolean {
  return session.hostId === command.target.hostId && session.provider === command.target.provider &&
    session.sessionId === command.target.sessionId;
}

export class RuntimeCommandRouter {
  readonly #options: RuntimeCommandRouterOptions;

  constructor(options: RuntimeCommandRouterOptions) {
    if (!Number.isSafeInteger(options.controllerLeaseEpoch) || options.controllerLeaseEpoch <= 0 ||
        options.controllerLeaseEpoch > 0xffff_ffff) {
      throw new Error("Controller lease epoch must be a non-zero uint32");
    }
    this.#options = options;
  }

  async #focus(command: Extract<WatchCommand, { readonly action: "desktop.session.focus" }>,
               sessions: readonly SessionState[]): Promise<WatchCommandResult> {
    const alreadyFocused = this.#options.isConversationFocused?.(
      command.target.provider, command.target.sessionId) === true;
    // Repeated Watch focus messages for the same task are common while BLE is
    // catching up. Clearing the cache here opened a race where Voice had just
    // restored the task but the duplicate command made submit reject it at
    // once. A different task still invalidates the old destination before any
    // asynchronous navigation begins.
    if (!alreadyFocused) {
      this.#options.onApplicationFocusInvalidated?.(command.target.provider);
    }
    const result = await routeDesktopSessionFocus(command, {
      localHostId: this.#options.localHostId,
      sessions,
      adapters: this.#options.focusAdapters,
    });
    if (result.status === "focused") {
      if (result.app) this.#options.onApplicationFocused?.(command.target.provider, result.app);
      this.#options.onConversationFocused?.(command.target.provider, command.target.sessionId);
      return { status: "accepted" };
    }
    if (result.status === "app_focused") {
      // The application was raised but the conversation was not switched. The
      // Watch renders this distinctly, so it must not be folded into a
      // rejection - doing so told the wearer the switch was unsupported while
      // the application was coming forward in front of them.
      this.#options.onApplicationFocused?.(command.target.provider, result.app);
      this.#options.onConversationFocused?.(command.target.provider, command.target.sessionId);
      return { status: "accepted", outcome: "app_focused" };
    }
    // A cached same-task destination is retained only while the repeated
    // focus succeeds. If the desktop can no longer raise it, fail closed for
    // the following Voice submit as well.
    if (alreadyFocused) {
      this.#options.onApplicationFocusInvalidated?.(command.target.provider);
    }
    return { status: "rejected", reason: "provider_unavailable" };
  }

  async handle(command: WatchCommand, context: WatchExchangeContext): Promise<WatchCommandResult> {
    if (!this.#options.controllerWatchSessionId ||
        context.watchSessionId !== this.#options.controllerWatchSessionId) {
      return { status: "rejected", reason: "stale_lease" };
    }
    if (command.target.hostId !== this.#options.localHostId) {
      return { status: "rejected", reason: "provider_unavailable" };
    }
    const sessions = this.#options.getSessions();
    const session = sessions.find((candidate) => sameSession(candidate, command));

    // Focus navigates the desktop rather than writing to the session, so the
    // router applies no write-ownership check of its own; presence, host and
    // connectivity are decided once, inside the focus router.
    if (command.action === "desktop.session.focus") return this.#focus(command, sessions);

    // Focus is authenticated navigation, not a mutation. A Bridge restart issues
    // a new controller lease, but the Watch may still be displaying the last
    // verified task snapshot while the replacement snapshot is crossing BLE.
    // Allow that already-paired Watch to navigate; every write/approval/voice
    // action below continues to require the current controller lease.
    if (command.target.leaseEpoch !== this.#options.controllerLeaseEpoch) {
      return { status: "rejected", reason: "stale_lease" };
    }

    // Desktop follow-ups address the machine, not a provider session, so they
    // are answered before the provider adapter lookup: requiring a writable
    // session here would refuse exactly the case they exist for - dictation that
    // was delivered to an application window rather than through a session API.
    if (command.action === "desktop.input.clear" || command.action === "desktop.input.submit") {
      const desktop = this.#options.desktopInput;
      if (!desktop) return { status: "rejected", reason: "unsupported" };
      try {
        if (command.action === "desktop.input.clear") await desktop.clear(command);
        else await desktop.submit(command);
        return { status: "accepted" };
      } catch {
        return { status: "rejected", reason: "provider_unavailable" };
      }
    }

    // Questions are answered against the observation the question adapter holds,
    // not through the session-write path: the Watch only ever acts on what that
    // adapter projected, and the adapter re-binds the answer to it.
    if (command.action === "question.answer") {
      if (command.target.provider !== "dsh") return { status: "rejected", reason: "invalid_command" };
      const answerer = this.#options.questionAnswerer;
      if (!answerer) return { status: "rejected", reason: "unsupported" };
      try {
        return await answerer.answerQuestion(command);
      } catch {
        return { status: "rejected", reason: "provider_unavailable" };
      }
    }

    // A read mark changes only what the Bridge shows (and Desktop's unread dot),
    // never the conversation, so it needs no writable session either.
    if (command.action === "notice.read") {
      const reader = this.#options.noticeReader;
      if (!reader) return { status: "rejected", reason: "unsupported" };
      let result: WatchCommandResult;
      try {
        result = await reader.markRead(command);
      } catch {
        return { status: "rejected", reason: "provider_unavailable" };
      }
      // Tapping a COMPLETED notification is how the wearer finds that
      // conversation on the computer: once it is marked read, bring it forward
      // too. Navigation runs after the answer so a slow window switch never
      // delays or fails the read mark the Watch is waiting for.
      if (result.status === "accepted") {
        const focus = { ...command, action: "desktop.session.focus" as const, source: "notification" as const,
          sourceId: command.target.sessionId };
        void this.#focus(focus as Extract<WatchCommand, { readonly action: "desktop.session.focus" }>, sessions)
          .then((focused) => process.stdout.write(`VibeCoding Desktop focus after notice ${command.target.provider} -> ` +
            `${focused.status}${focused.status === "rejected" ? ` (${focused.reason})` : ""}\n`))
          .catch(() => undefined);
      }
      return result;
    }

    const adapter = this.#options.providerAdapters?.find((candidate) => candidate.provider === command.target.provider);
    if (!adapter) return { status: "rejected", reason: "provider_unavailable" };
    try {
      if (command.action === "approval.respond") {
        const pending = this.#options.getPendingApproval?.() ?? null;
        if (!pending || pending.requestId !== command.requestId || pending.hostId !== command.target.hostId ||
            pending.provider !== command.target.provider || pending.sessionId !== command.target.sessionId ||
            !pending.availableDecisions.includes(command.decision)) {
          return { status: "rejected", reason: "invalid_command" };
        }
        if (command.decision === "approve_for_session" && !adapter.supportsApprovalAll) {
          return { status: "rejected", reason: "unsupported" };
        }
        await adapter.respondApproval(command);
        this.#options.onApprovalResolved?.(pending, command.decision);
      }
      else if (command.action === "turn.interrupt") {
        const pending = this.#options.getPendingApproval?.() ?? null;
        const interruptsPending = pending && pending.hostId === command.target.hostId &&
          pending.provider === command.target.provider && pending.sessionId === command.target.sessionId &&
          pending.turnId === command.turnId && pending.availableDecisions.includes("cancel");
        if (!interruptsPending && (!session || !canWriteSession(session))) {
          return { status: "rejected", reason: "provider_unavailable" };
        }
        await adapter.interruptTurn(command);
        if (interruptsPending) {
          this.#options.onApprovalResolved?.(pending, "cancel");
        }
      }
      else if (!session || !canWriteSession(session)) {
        return { status: "rejected", reason: "provider_unavailable" };
      }
      else if (adapter.revokeSessionApproval) await adapter.revokeSessionApproval(command);
      else return { status: "rejected", reason: "unsupported" };
      return { status: "accepted" };
    } catch {
      return { status: "rejected", reason: "provider_unavailable" };
    }
  }
}
