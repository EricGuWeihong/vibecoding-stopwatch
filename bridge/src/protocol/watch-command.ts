import type { ApprovalDecision } from "../domain/approval.ts";
import { isProviderId, type ProviderId } from "../domain/session.ts";
import type { WatchDesktopFocusRequest } from "../../../shared/watch-ui/model.ts";

export const BRIDGE_PROTOCOL_VERSION = "0.1.0-m0" as const;

export interface CommandTarget {
  readonly hostId: string;
  readonly provider: ProviderId;
  readonly sessionId: string;
  readonly leaseEpoch: number;
}

interface CommandBase {
  readonly protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  readonly commandId: string;
  readonly target: CommandTarget;
  readonly createdAt: string;
}

export type WatchCommand =
  | (CommandBase & {
      readonly action: "approval.respond";
      readonly requestId: string;
      readonly decision: ApprovalDecision;
    })
  | (CommandBase & {
      readonly action: "turn.interrupt";
      readonly turnId: string;
    })
  | (CommandBase & {
      readonly action: "approval_all.revoke";
    })
  | (CommandBase & {
      readonly action: "desktop.session.focus";
      readonly source: "task" | "notification";
      readonly sourceId: string;
    })
  /**
   * Follow-ups to a delivered dictation, addressed to the desktop rather than to
   * a provider session: clearing the field the text landed in, and submitting it.
   *
   * `desktop.input.submit` synthesises Return, which the decision log otherwise
   * forbids. The prohibition is on *automatic* submission - the wearer here has
   * seen the text arrive and pressed a key. `desktop.input.clear` empties the
   * whole field, not only the dictated part, because the two cannot be told
   * apart from outside the application.
   *
   * `voiceSessionId` names the dictation whose delivered draft the wearer was
   * looking at when they pressed the key. The target alone does not: the next
   * dictation into the same application has the same target, and a follow-up
   * that arrives late must not clear or submit that newer draft.
   */
  | (CommandBase & { readonly action: "desktop.input.clear"; readonly voiceSessionId?: string })
  | (CommandBase & { readonly action: "desktop.input.submit"; readonly voiceSessionId?: string })
  /**
   * Answers the snapshot's `question`. `answers[i]` holds the chosen option
   * indexes for `question.items[i]`: one array per item, in order, never empty.
   * The target must name the question's DSH session; the provider checks the
   * exact counts, single-select and option ranges against what it showed.
   */
  | (CommandBase & {
      readonly action: "question.answer";
      readonly requestId: string;
      readonly answers: readonly (readonly number[])[];
    })
  /**
   * The wearer cleared a finished run ("COMPLETED") on the Watch. The Bridge
   * stops showing that session as finished-and-unread until it runs or finishes
   * again, and asks the desktop to mark the conversation read where it can.
   */
  | (CommandBase & {
      readonly action: "notice.read";
      readonly kind: "completed";
    });

/** Protocol-level bounds; the provider re-checks against the projected question. */
const QUESTION_MAX_ITEMS = 4;
const QUESTION_MAX_OPTIONS = 4;

function isQuestionAnswers(value: unknown): value is readonly (readonly number[])[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= QUESTION_MAX_ITEMS &&
    value.every((choices) => Array.isArray(choices) && choices.length >= 1 && choices.length <= QUESTION_MAX_OPTIONS &&
      choices.every((choice) => Number.isSafeInteger(choice) && choice >= 0 && choice < QUESTION_MAX_OPTIONS) &&
      new Set(choices).size === choices.length);
}

export type MutatingWatchCommand = Exclude<WatchCommand, { readonly action: "desktop.session.focus" }>;

export function desktopFocusCommand(
  request: WatchDesktopFocusRequest,
  leaseEpoch: number,
  commandId: string,
  createdAt: string,
): WatchCommand {
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    commandId,
    createdAt,
    action: "desktop.session.focus",
    source: request.source,
    sourceId: request.sourceId,
    target: {
      hostId: request.hostId,
      provider: request.provider,
      sessionId: request.sessionId,
      leaseEpoch,
    },
  };
}

export function isWatchCommand(value: unknown): value is WatchCommand {
  if (typeof value !== "object" || value === null) return false;
  const command = value as Partial<WatchCommand>;
  const safeText = (candidate: unknown, maxLength: number): candidate is string =>
    typeof candidate === "string" && candidate.length > 0 && candidate.length <= maxLength &&
    !/[\x00\r\n]/u.test(candidate);
  return (
    command.protocolVersion === BRIDGE_PROTOCOL_VERSION &&
    safeText(command.commandId, 160) &&
    safeText(command.createdAt, 64) && Number.isFinite(Date.parse(command.createdAt)) &&
    typeof command.target === "object" &&
    command.target !== null &&
    safeText(command.target.hostId, 96) &&
    isProviderId(command.target.provider) &&
    safeText(command.target.sessionId, 256) &&
    Number.isSafeInteger(command.target.leaseEpoch) && command.target.leaseEpoch > 0 &&
    command.target.leaseEpoch <= 0xffff_ffff &&
    ((command.action === "approval.respond" &&
      safeText((command as Partial<Extract<WatchCommand, { action: "approval.respond" }>>).requestId, 160) &&
      ["approve_once", "approve_for_session", "reject", "cancel"].includes(
        (command as Partial<Extract<WatchCommand, { action: "approval.respond" }>>).decision ?? "",
      )) ||
      (command.action === "turn.interrupt" &&
        safeText((command as Partial<Extract<WatchCommand, { action: "turn.interrupt" }>>).turnId, 160)) ||
      command.action === "approval_all.revoke" ||
      (command.action === "desktop.session.focus" &&
        ((command as Partial<Extract<WatchCommand, { action: "desktop.session.focus" }>>).source === "task" ||
          (command as Partial<Extract<WatchCommand, { action: "desktop.session.focus" }>>).source === "notification") &&
        safeText((command as Partial<Extract<WatchCommand, { action: "desktop.session.focus" }>>).sourceId, 160)) ||
      ((command.action === "desktop.input.clear" || command.action === "desktop.input.submit") &&
        ((command as { readonly voiceSessionId?: unknown }).voiceSessionId === undefined ||
          safeText((command as { readonly voiceSessionId?: unknown }).voiceSessionId, 64))) ||
      (command.action === "question.answer" && command.target.provider === "dsh" &&
        safeText((command as Partial<Extract<WatchCommand, { action: "question.answer" }>>).requestId, 160) &&
        isQuestionAnswers((command as Partial<Extract<WatchCommand, { action: "question.answer" }>>).answers)) ||
      (command.action === "notice.read" &&
        (command as Partial<Extract<WatchCommand, { action: "notice.read" }>>).kind === "completed"))
  );
}

export function isMutatingWatchCommand(value: unknown): value is MutatingWatchCommand {
  if (!isWatchCommand(value)) return false;
  return value.action !== "desktop.session.focus";
}
