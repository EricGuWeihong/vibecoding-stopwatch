import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { DesktopSessionFocusAdapter, DesktopFocusResult } from "../../desktop/session-focus.ts";
import type { SessionState } from "../../domain/session.ts";
import type { WatchCommand } from "../../protocol/watch-command.ts";
import { DEFAULT_DESKTOP_DELIVERY_LIFETIME_MS } from "../../input/desktop-delivery-controller.ts";
import { VoiceFailure } from "../../voice/voice-failure.ts";
import type { VoiceDeliveryContext, VoicePromptAdapter } from "../../voice/wifi-voice-session.ts";
import {
  DSH_COMPANION_PROTOCOL_VERSION,
  type DshCompanionClient,
  type DshCompanionCommand,
  type DshCompanionOperation,
  type DshCompanionReceipt,
} from "./companion-client.ts";

type ClearCommand = Extract<WatchCommand, { readonly action: "desktop.input.clear" }>;
type SubmitCommand = Extract<WatchCommand, { readonly action: "desktop.input.submit" }>;

export interface DshCommandExecutor {
  execute(command: DshCompanionCommand): Promise<DshCompanionReceipt>;
}

export interface DshApplicationFocus {
  activate(target: string): Promise<{ readonly bundleId: string }>;
}

interface DshDelivery {
  readonly voiceSessionId: string;
  readonly target: VoiceDeliveryContext["target"];
  /** Monotonic time the draft was written; Reset/Send expire after the delivery lifetime. */
  readonly deliveredAtMs: number;
  readonly pending?: {
    readonly watchCommandId: string;
    readonly command: DshCompanionCommand;
  };
}

export type DshDesktopTimingStage =
  "app_activate" | "companion_focus" | "exact_session_confirm" | "draft" | "reset" | "submit";

export interface DshDesktopTimingEvent {
  readonly event: "vibecoding.dsh.timing";
  readonly stage: DshDesktopTimingStage;
  readonly durationMs: number;
  readonly sessionId: string;
  readonly outcome: "ok" | "failed";
}

export type DshDesktopTimingObserver = (event: DshDesktopTimingEvent) => void;

export interface DshDesktopTimingOptions {
  readonly now?: () => number;
  readonly slowThresholdMs?: number;
  readonly onTiming?: DshDesktopTimingObserver | null;
  /** Monotonic clock for the Reset/Send lifetime, so a wall-clock change cannot extend it. */
  readonly wallClock?: () => number;
  readonly deliveryLifetimeMs?: number;
  /** One line per tolerated window-activation failure; defaults to stderr. */
  readonly onDiagnostic?: ((line: string) => void) | null;
}

const DEFAULT_SLOW_THRESHOLD_MS = 750;

function writeDshDesktopTiming(event: DshDesktopTimingEvent): void {
  process.stderr.write(`${JSON.stringify(event)}\n`);
}

/** The helper's error code only - never its message, which may name a window. */
function activationErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : "unknown";
}

function companionCommand(
  sessionId: string,
  operation: DshCompanionOperation,
  text?: string,
): DshCompanionCommand {
  return {
    protocolVersion: DSH_COMPANION_PROTOCOL_VERSION,
    commandId: `bridge-${randomUUID()}`,
    expiresAt: new Date(Date.now() + 10_000).toISOString(),
    sessionId,
    operation,
    ...(operation === "draft" ? { text: text ?? "" } : {}),
  };
}

function sameTarget(command: ClearCommand | SubmitCommand, delivery: DshDelivery): boolean {
  const target = delivery.target;
  return target.provider === "dsh" && command.target.hostId === target.hostId &&
    command.target.provider === "dsh" && command.target.sessionId === target.sessionId &&
    command.target.leaseEpoch === target.leaseEpoch;
}

// A 4xx from the Companion means the request or operation was refused without being
// applied, and its idempotency cache would replay the same refusal. 5xx (adapter
// failure, renderer unavailable), timeouts, dropped connections and malformed receipts
// leave the outcome ambiguous, so those keep the exact mutation for replay.
function isDefiniteRejection(error: unknown): boolean {
  const status = error instanceof Error
    ? /^DSH Companion rejected command \((\d{3})\)$/u.exec(error.message)?.[1]
    : undefined;
  return status !== undefined && status.startsWith("4");
}

export class DshDesktopAdapter implements DesktopSessionFocusAdapter, VoicePromptAdapter {
  readonly provider = "dsh" as const;
  readonly canResumeObserved = true;
  readonly #client: DshCommandExecutor;
  readonly #applicationFocus?: DshApplicationFocus;
  readonly #now: () => number;
  readonly #slowThresholdMs: number;
  readonly #onTiming: DshDesktopTimingObserver | null;
  readonly #wallClock: () => number;
  readonly #deliveryLifetimeMs: number;
  readonly #onDiagnostic: ((line: string) => void) | null;
  #delivery: DshDelivery | null = null;
  #revision = 0;
  #tail: Promise<void> = Promise.resolve();

  #serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  constructor(
    client: DshCommandExecutor | DshCompanionClient,
    applicationFocus?: DshApplicationFocus,
    timing: DshDesktopTimingOptions = {},
  ) {
    this.#client = client;
    this.#applicationFocus = applicationFocus;
    this.#now = timing.now ?? performance.now.bind(performance);
    this.#slowThresholdMs = timing.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS;
    this.#onTiming = timing.onTiming === undefined ? writeDshDesktopTiming : timing.onTiming;
    this.#wallClock = timing.wallClock ?? (() => performance.now());
    this.#deliveryLifetimeMs = timing.deliveryLifetimeMs ?? DEFAULT_DESKTOP_DELIVERY_LIFETIME_MS;
    this.#onDiagnostic = timing.onDiagnostic === undefined
      ? (line) => process.stderr.write(`${line}\n`) : timing.onDiagnostic;
  }

  #activationFailed(step: "activate" | "reactivate", sessionId: string, error: unknown): void {
    try {
      this.#onDiagnostic?.(`VibeCoding DSH window ${step} failed (code=${activationErrorCode(error)}` +
        ` session=${sessionId}); continuing through the Companion exact-session route`);
    } catch {
      // Diagnostics must never change focus or delivery behavior.
    }
  }

  #timing(stage: DshDesktopTimingStage, startedAt: number, sessionId: string,
          outcome: "ok" | "failed"): void {
    const durationMs = Math.round(Math.max(0, this.#now() - startedAt));
    if (outcome === "ok" && durationMs < this.#slowThresholdMs) return;
    try {
      this.#onTiming?.(Object.freeze({
        event: "vibecoding.dsh.timing",
        stage,
        durationMs,
        sessionId,
        outcome,
      }));
    } catch {
      // Diagnostics must never change focus or delivery behavior.
    }
  }

  async #measure<T>(stage: DshDesktopTimingStage, sessionId: string,
                    action: () => Promise<T>): Promise<T> {
    const startedAt = this.#now();
    try {
      const result = await action();
      this.#timing(stage, startedAt, sessionId, "ok");
      return result;
    } catch (error) {
      this.#timing(stage, startedAt, sessionId, "failed");
      throw error;
    }
  }

  async #focusExactSession(sessionId: string): Promise<string | undefined> {
    // DSH's renderer API changes the conversation but does not ask Windows to
    // foreground the Electron window, so the window is raised as a courtesy:
    // lock the exact HWND first, navigate the renderer, then reactivate that
    // same HWND. Delivery never depends on it - draft, Reset and Send go to the
    // Companion by session id, and the Companion's `actual.activeSessionId` is
    // what proves the target. Windows refusing the foreground (activation_refused)
    // therefore only costs the raise, not the dictation.
    let application: { readonly bundleId: string } | undefined;
    if (this.#applicationFocus) {
      try {
        application = await this.#measure("app_activate", sessionId,
          () => this.#applicationFocus!.activate("provider:dsh"));
      } catch (error) {
        this.#activationFailed("activate", sessionId, error);
      }
    }
    const receipt = await this.#measure("companion_focus", sessionId,
      () => this.#client.execute(companionCommand(sessionId, "focus")));
    return await this.#measure("exact_session_confirm", sessionId, async () => {
      if (receipt.requested.sessionId !== sessionId || receipt.requested.operation !== "focus" ||
          receipt.actual.activeSessionId !== sessionId) {
        throw new Error("DSH Companion target confirmation mismatch");
      }
      if (!application) return undefined;
      try {
        const confirmed = await this.#applicationFocus!.activate(application.bundleId);
        if (confirmed.bundleId !== application.bundleId) {
          throw Object.assign(new Error("DeepSeek Harness foreground target changed during session navigation"),
            { code: "focus_changed" });
        }
        return confirmed.bundleId;
      } catch (error) {
        // The exact session is already confirmed; only the raise is lost.
        this.#activationFailed("reactivate", sessionId, error);
        return undefined;
      }
    });
  }

  async focus(session: SessionState): Promise<DesktopFocusResult> {
    return await this.#serialized(() => this.#focus(session));
  }

  async #focus(session: SessionState): Promise<DesktopFocusResult> {
    if (session.provider !== "dsh") return { status: "failed", reason: "DSH adapter received another provider" };
    try {
      const app = await this.#focusExactSession(session.sessionId);
      return { status: "focused", ...(app ? { app } : {}) };
    } catch (error) {
      return { status: "failed", reason: error instanceof Error ? error.message : "DSH focus failed" };
    }
  }

  async prepareTarget(sessionId: string): Promise<void> {
    await this.#serialized(() => this.#focusExactSession(sessionId));
  }

  async submitText(sessionId: string, text: string, context?: VoiceDeliveryContext): Promise<string> {
    return await this.#serialized(() => this.#submitText(sessionId, text, context));
  }

  async #submitText(sessionId: string, text: string, context?: VoiceDeliveryContext): Promise<string> {
    if (context && (context.target.provider !== "dsh" || context.target.sessionId !== sessionId)) {
      this.#timing("draft", this.#now(), sessionId, "failed");
      throw new VoiceFailure("window_focus_changed", "The selected DSH task changed before delivery.",
        "conversation_not_focused");
    }
    // A new dictation attempt retires the previous draft binding even if delivery
    // later fails. Reset/Send must not act on a stale, ambiguously changed field.
    this.#delivery = null;
    this.#revision += 1;
    await this.#focusExactSession(sessionId);
    await this.#measure("draft", sessionId,
      () => this.#client.execute(companionCommand(sessionId, "draft", text)));
    this.#delivery = context ? { voiceSessionId: context.voiceSessionId,
      target: Object.freeze({ ...context.target }), deliveredAtMs: this.#wallClock() } : null;
    return `dsh-${sessionId}`;
  }

  async clear(command: ClearCommand): Promise<DshCompanionReceipt> {
    return await this.#serialized(() => this.#followUp(command, "clear"));
  }

  async submit(command: SubmitCommand): Promise<DshCompanionReceipt> {
    return await this.#serialized(() => this.#followUp(command, "submit"));
  }

  async #followUp(
    command: ClearCommand | SubmitCommand,
    operation: "clear" | "submit",
  ): Promise<DshCompanionReceipt> {
    const stage = operation === "clear" ? "reset" : "submit";
    const delivery = this.#delivery;
    if (!delivery || !sameTarget(command, delivery) || typeof command.voiceSessionId !== "string" ||
        command.voiceSessionId.length === 0 || command.voiceSessionId !== delivery.voiceSessionId) {
      // Reset/Send act only on the draft of the dictation the Watch names, so a
      // withheld or repeated command cannot act on a later or earlier draft.
      this.#timing(stage, this.#now(), command.target.sessionId, "failed");
      throw new Error("DSH input command target does not match the delivered prompt");
    }
    if (this.#wallClock() - delivery.deliveredAtMs > this.#deliveryLifetimeMs) {
      // Same bound as the other desktop targets: a Reset/Send long after the
      // draft arrived would press keys in a context nobody is looking at.
      this.#delivery = null;
      this.#timing(stage, this.#now(), command.target.sessionId, "failed");
      throw new Error("DSH input delivery has expired; dictate again");
    }
    if (delivery.pending && Date.parse(delivery.pending.command.expiresAt) <= Date.now()) {
      this.#delivery = null;
      throw new Error("DSH input retry deadline expired; check Desktop before dictating again");
    }
    if (delivery.pending && (delivery.pending.watchCommandId !== command.commandId ||
        delivery.pending.command.operation !== operation)) {
      throw new Error("DSH pending input retry must reuse its original command ID and operation");
    }
    const revision = this.#revision;
    this.#delivery = null;
    let pending = delivery.pending;
    try {
      await this.#focusExactSession(command.target.sessionId);
      // Mint the mutation only after focus succeeds so slow focus cannot eat its deadline.
      pending ??= { watchCommandId: command.commandId,
        command: companionCommand(command.target.sessionId, operation) };
      const sent = pending;
      // Reuse ID, deadline, target and payload byte-for-byte after a lost reply.
      // Never generate a second mutation ID merely because acknowledgement failed.
      return await this.#measure(stage, command.target.sessionId,
        () => this.#client.execute(sent.command));
    } catch (error) {
      if (!this.#delivery && this.#revision === revision) {
        this.#delivery = pending && !isDefiniteRejection(error)
          ? { ...delivery, pending }
          : { voiceSessionId: delivery.voiceSessionId, target: delivery.target,
            deliveredAtMs: delivery.deliveredAtMs };
      }
      throw error;
    }
  }
}
