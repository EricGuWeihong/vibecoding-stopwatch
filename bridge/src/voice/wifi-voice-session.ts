import { canWriteSession, type SessionState } from "../domain/session.ts";
import { reportDesktopTiming, type DesktopTimingObserver } from "../desktop/desktop-timing.ts";
import type { WatchExchangeContext } from "../service/watch-exchange-service.ts";
import { VoiceFailure } from "./voice-failure.ts";
import { sanitizeDictationText } from "./dictation-text.ts";
import {
  VoicePcmSessionReceiver,
  validVoicePcmStart,
  type VoicePcmAck,
  type VoicePcmCancel,
  type VoicePcmFinish,
  type VoicePcmSink,
  type VoicePcmStart,
  type VoiceProcessingSettled,
  type VoiceUploadMeasured,
  type VoiceReviewResult,
} from "./pcm-session.ts";
import { VoiceSpoolIdentityConflictError, VoiceSpoolStore,
  type VoiceSpoolSession, type VoiceSpoolSweepResult } from "./voice-spool.ts";

export type VoiceRequestType = "voice.start" | "voice.chunk" | "voice.finish" | "voice.status" | "voice.cancel" | "voice.submit";

/**
 * `window` is not a provider session: it addresses the focused desktop window,
 * and its `sessionId` slot carries that window's bundle id. It is the one target
 * that behaves identically on every machine, since it needs no provider API.
 */
export type VoiceTargetProvider = "codex" | "claude" | "dsh" | "window";

export interface VoiceDeliveryContext {
  readonly voiceSessionId: string;
  readonly target: NonNullable<VoicePcmStart["target"]>;
}

export interface VoicePromptAdapter {
  readonly provider: VoiceTargetProvider;
  readonly canResumeObserved: boolean;
  submitText(sessionId: string, text: string, context?: VoiceDeliveryContext): Promise<string>;
  /**
   * Gets the destination ready while the wearer is still speaking.
   *
   * Raising an application costs up to two seconds, and doing it inside submit
   * put that on the one path the wearer is waiting on: the text existed and the
   * desktop was still coming forward. Recording is dead time on the desktop, so
   * the switch happens there instead. Optional, best effort, and never fatal -
   * submit still activates if this did not run or did not take.
   */
  prepareTarget?(sessionId: string): Promise<void>;
}

export interface VoicePcmWireChunk {
  readonly type: "voice.chunk";
  readonly voiceSessionId: string;
  readonly sequence: number;
  readonly pcmBase64: string;
}

export interface WifiVoiceSessionOptions {
  /**
   * Brings the provider's conversation forward as recording starts, reporting
   * whether it switched one. Recording is dead time on the desktop, so the
   * switch belongs here rather than on the submit the wearer is waiting on.
   */
  readonly prepareConversation?: (provider: string, conversationId?: string) => Promise<boolean>;
  /** Revalidates and restores the exact task immediately before desktop input. */
  readonly ensureConversation?: (provider: string, conversationId?: string) => Promise<boolean>;
  readonly localHostId: string;
  readonly controllerWatchSessionId: string | null;
  readonly controllerLeaseEpoch: number;
  readonly getSessions: () => readonly SessionState[];
  readonly createSink: (start: VoicePcmStart, context: WatchExchangeContext) => VoicePcmSink | Promise<VoicePcmSink>;
  readonly promptAdapters?: readonly VoicePromptAdapter[];
  readonly onProcessingSettled?: (event: VoiceProcessingSettled) => void;
  readonly onUploadMeasured?: (event: VoiceUploadMeasured) => void;
  readonly onIdleSessionExpired?: (event: {
    readonly voiceSessionId: string;
    readonly transportKind: "wifi" | "ble";
    readonly phase: "awaiting_first_chunk" | "streaming" | "session";
    /** True only when expiry was detected by the background sweep, outside an exchange. */
    readonly reconnectSafe: boolean;
    readonly error: Error;
  }) => void;
  readonly onDesktopTiming?: DesktopTimingObserver;
  readonly now?: () => number;
  /** Production Bridge path. Tests may omit it to keep the router filesystem-free. */
  readonly voiceSpoolDirectory?: string;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function objectPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Voice payload must be an object");
  }
  return payload as Record<string, unknown>;
}

function parseStart(payload: unknown): VoicePcmStart {
  const value = objectPayload(payload);
  // The key set is validated exactly, per format: an Opus session carries the
  // container parameters the desktop needs, and a PCM session must not carry
  // them - otherwise the same payload could be read two ways.
  const base = ["type", "voiceSessionId", "format", "sampleRate", "channels"];
  const opus = [...base, "frameDurationMs", "preSkip"];
  const accepted = value.format === "opus"
    ? exactKeys(value, opus) || exactKeys(value, [...opus, "target"])
    : exactKeys(value, base) || exactKeys(value, [...base, "target"]);
  if (!accepted || value.type !== "voice.start") {
    throw new Error("Invalid voice start payload");
  }
  return value as unknown as VoicePcmStart;
}

function parseChunk(payload: unknown): VoicePcmWireChunk {
  const value = objectPayload(payload);
  if (!exactKeys(value, ["type", "voiceSessionId", "sequence", "pcmBase64"]) ||
      value.type !== "voice.chunk" || typeof value.voiceSessionId !== "string" ||
      !Number.isSafeInteger(value.sequence) || typeof value.pcmBase64 !== "string" ||
      value.pcmBase64.length < 4 || value.pcmBase64.length > 10_924 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.pcmBase64)) {
    throw new Error("Invalid voice chunk payload");
  }
  const bytes = Buffer.from(value.pcmBase64, "base64");
  if (bytes.toString("base64") !== value.pcmBase64) throw new Error("Non-canonical voice PCM base64");
  return value as unknown as VoicePcmWireChunk;
}

function parseFinish(payload: unknown): VoicePcmFinish {
  const value = objectPayload(payload);
  if (!exactKeys(value, ["type", "voiceSessionId", "totalChunks", "totalBytes", "audioSha256"]) ||
      value.type !== "voice.finish") {
    throw new Error("Invalid voice finish payload");
  }
  return value as unknown as VoicePcmFinish;
}

function parseCancel(payload: unknown): VoicePcmCancel {
  const value = objectPayload(payload);
  // The device attaches its capture state to every cancel, so that a stalled
  // capture can be told apart from a healthy one from the desktop side - the
  // Bridge's own diagnostic log already reads both fields. They are accepted
  // here as an optional pair rather than tolerated wholesale: an exact key set
  // is still what distinguishes a well-formed cancel from a malformed one.
  const base = ["type", "voiceSessionId", "reason"];
  const withDiagnostics = [...base, "deviceCaptureStatus", "deviceCapturedBytes"];
  if ((!exactKeys(value, base) && !exactKeys(value, withDiagnostics)) ||
      value.type !== "voice.cancel") {
    throw new Error("Invalid voice cancel payload");
  }
  return value as unknown as VoicePcmCancel;
}

function parseStatus(payload: unknown): { readonly type: "voice.status"; readonly voiceSessionId: string } {
  const value = objectPayload(payload);
  if (!exactKeys(value, ["type", "voiceSessionId"]) || value.type !== "voice.status" ||
      typeof value.voiceSessionId !== "string") throw new Error("Invalid voice status payload");
  return value as { readonly type: "voice.status"; readonly voiceSessionId: string };
}

function parseSubmit(payload: unknown): Pick<VoicePcmStart, "voiceSessionId" | "target"> & { readonly type: "voice.submit" } {
  const value = objectPayload(payload);
  const target = value.target as Record<string, unknown> | undefined;
  // One condition per check: collapsing them into a single `if` meant a
  // rejected Input reported only "Invalid voice submit payload", which is
  // indistinguishable across a dozen different causes.
  const reject = (why: string): never => {
    throw new VoiceFailure("invalid_request", "Invalid voice submit payload", why);
  };
  if (!exactKeys(value, ["type", "voiceSessionId", "target"])) reject(`keys=${Object.keys(value).sort().join("|")}`);
  if (value.type !== "voice.submit") reject(`type=${String(value.type)}`);
  if (typeof value.voiceSessionId !== "string") reject("voiceSessionId not a string");
  if (!target || typeof target !== "object" || Array.isArray(target)) reject("target not an object");
  if (!exactKeys(target!, ["hostId", "provider", "sessionId", "leaseEpoch"])) {
    reject(`targetKeys=${Object.keys(target!).sort().join("|")}`);
  }
  if (typeof target!.hostId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(target!.hostId as string)) {
    reject(`hostId=${JSON.stringify(target!.hostId)}`);
  }
  if (target!.provider !== "codex" && target!.provider !== "claude" && target!.provider !== "dsh" &&
      target!.provider !== "window") {
    reject(`provider=${String(target!.provider)}`);
  }
  if (typeof target!.sessionId !== "string" || (target!.sessionId as string).length === 0 ||
      (target!.sessionId as string).length > 128 || /[\x00\r\n]/u.test(target!.sessionId as string)) {
    reject(`sessionIdLength=${String((target!.sessionId as string | undefined)?.length)}`);
  }
  if (!Number.isSafeInteger(target!.leaseEpoch) || Number(target!.leaseEpoch) <= 0 ||
      Number(target!.leaseEpoch) > 0xffff_ffff) {
    reject(`leaseEpoch=${String(target!.leaseEpoch)}`);
  }
  return value as unknown as Pick<VoicePcmStart, "voiceSessionId" | "target"> & { readonly type: "voice.submit" };
}

function sameTarget(session: SessionState, target: NonNullable<VoicePcmStart["target"]>): boolean {
  return session.hostId === target.hostId && session.provider === target.provider &&
    session.sessionId === target.sessionId;
}

export class WifiVoiceSessionRouter {
  readonly #options: WifiVoiceSessionOptions;
  readonly #receivers = new Map<string, {
    readonly receiver: VoicePcmSessionReceiver;
    readonly start: VoicePcmStart;
    readonly transportKind: "wifi" | "ble";
    readonly prepareAttempt?: Promise<boolean>;
    expiryReported?: boolean;
    submitTarget?: NonNullable<VoicePcmStart["target"]>;
    submitAttempt?: Promise<string>;
  }>();
  readonly #queues = new Map<string, Promise<void>>();
  readonly #spoolStore: VoiceSpoolStore | null;

  /**
   * Deletes retained recordings that are past their age limit or over the
   * spool's size limit. Called when the Bridge starts and periodically after;
   * a recording in progress is never affected.
   */
  async sweepVoiceSpool(): Promise<VoiceSpoolSweepResult | null> {
    return this.#spoolStore ? await this.#spoolStore.sweep() : null;
  }

  /**
   * A device that stalls mid-upload sends nothing at all, and the session
   * timeout is only evaluated when a request arrives - so a stuck upload left
   * no trace on the desktop and produced no measurement. Sweeping externally is
   * the only way to observe that case.
   */
  async expireIdleSessions(): Promise<void> {
    for (const entry of this.#receivers.values()) {
      if (entry.receiver.state !== "recording") continue;
      try {
        await entry.receiver.expire();
      } catch (error) {
        this.#reportIdleExpiry(entry, error, true);
      }
    }
  }

  constructor(options: WifiVoiceSessionOptions) {
    if (!Number.isSafeInteger(options.controllerLeaseEpoch) || options.controllerLeaseEpoch <= 0 ||
        options.controllerLeaseEpoch > 0xffff_ffff) {
      throw new Error("Voice controller lease epoch must be a non-zero uint32");
    }
    this.#options = options;
    this.#spoolStore = options.voiceSpoolDirectory ? new VoiceSpoolStore(options.voiceSpoolDirectory) : null;
  }

  async close(): Promise<void> {
    await Promise.all([...this.#receivers.values()].map((entry) => entry.receiver.close()));
    this.#receivers.clear();
  }

  #timing(provider: string, stage: string, startedAt: number,
          outcome: "ok" | "failed" | "skipped"): void {
    const now = this.#options.now ?? (() => performance.now());
    reportDesktopTiming(this.#options.onDesktopTiming, { provider, operation: "voice", stage,
      durationMs: now() - startedAt, outcome });
  }

  #reportIdleExpiry(entry: {
    readonly start: VoicePcmStart;
    readonly transportKind: "wifi" | "ble";
    expiryReported?: boolean;
  }, error: unknown, reconnectSafe: boolean): void {
    if (entry.expiryReported) return;
    entry.expiryReported = true;
    const failure = error instanceof Error ? error : new Error("voice session expired");
    const detail = error instanceof VoiceFailure ? error.detail : "";
    const phase = /phase=awaiting_first_chunk/u.test(detail) ? "awaiting_first_chunk" as const
      : /phase=streaming/u.test(detail) ? "streaming" as const : "session" as const;
    try {
      this.#options.onIdleSessionExpired?.({
        voiceSessionId: entry.start.voiceSessionId,
        transportKind: entry.transportKind,
        phase,
        reconnectSafe,
        error: failure,
      });
    } catch { /* diagnostics and recovery hooks must not change session state */ }
  }

  async handle(type: VoiceRequestType, payload: unknown, context: WatchExchangeContext): Promise<VoicePcmAck> {
    const previous = this.#queues.get(context.watchSessionId) ?? Promise.resolve();
    let release = (): void => {};
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.#queues.set(context.watchSessionId, current);
    await previous.catch(() => undefined);
    try {
      return await this.#handleLocked(type, payload, context);
    } finally {
      release();
      if (this.#queues.get(context.watchSessionId) === current) this.#queues.delete(context.watchSessionId);
    }
  }

  async #handleLocked(type: VoiceRequestType, payload: unknown,
                      context: WatchExchangeContext): Promise<VoicePcmAck> {
    if (context.watchSessionId !== this.#options.controllerWatchSessionId ||
        !Number.isSafeInteger(context.transportLeaseEpoch) || context.transportLeaseEpoch <= 0) {
      throw new VoiceFailure("not_controller", "Voice request is not from the controller Watch");
    }

    if (type === "voice.start") {
      const start = parseStart(payload);
      if (!validVoicePcmStart(start)) {
        throw new VoiceFailure("invalid_request", "invalid voice start");
      }
      if (start.target && (start.target.leaseEpoch !== this.#options.controllerLeaseEpoch ||
          start.target.hostId !== this.#options.localHostId)) {
        throw new VoiceFailure("stale_lease", "Voice target has a stale controller lease");
      }
      // Writability is not decided here, for a session target any more than for
      // a window one: whether that destination accepts text minutes later, when
      // the reviewed text is actually sent, is the only answer that matters, and
      // submit asks it again on the path where the wearer can act on the answer.
      //
      // Refusing the recording over it was harmless while voice.start carried no
      // target at all. The moment it did, a device that had not yet seen a
      // focused window in its snapshot addressed a session instead - which is
      // ordinary a second after the app opens - and the recording was refused
      // outright as TARGET CLOSED rather than simply being delivered to the
      // window once one appeared.
      const existing = this.#receivers.get(context.watchSessionId);
      if (existing?.receiver.state === "recording") {
        if (existing.start.voiceSessionId === start.voiceSessionId &&
            sameVoiceAudioIdentity(existing.start, start)) {
          // Start responses can be lost after the Bridge has already accepted
          // the session or a chunk. The first target remains authoritative: a
          // refreshed Watch snapshot may reconstruct a different target during
          // reconnect, but it must never redirect already-recorded speech.
          return existing.receiver.resume(start.voiceSessionId);
        }
        if (existing.start.voiceSessionId === start.voiceSessionId) {
          throw new VoiceFailure("invalid_request",
            "Voice session identity conflicts with the active recording");
        }
        // A device that stalls mid-upload sends nothing at all - not even a
        // cancel - and the session timeout is only evaluated when a request
        // arrives, so the session stayed "recording" forever and blocked every
        // retry the device made once it recovered. Retire it on its own terms
        // first; a session still inside its budget is real concurrency and is
        // still rejected below.
        try {
          await existing.receiver.expire();
        } catch (error) {
          this.#reportIdleExpiry(existing, error, false);
        }
        if (existing.receiver.state === "recording") {
          throw new VoiceFailure("invalid_request", "Voice session is already recording");
        }
      }
      let spool: VoiceSpoolSession | undefined;
      try {
        spool = await this.#spoolStore?.openSession(start);
      } catch (error) {
        if (error instanceof VoiceSpoolIdentityConflictError) {
          throw new VoiceFailure("invalid_request",
            "Voice session identity conflicts with retained audio");
        }
        throw new VoiceFailure("internal", "Voice spool could not be opened",
          error instanceof Error ? error.message : "");
      }
      try {
        // Bring the destination forward now rather than at delivery. A failure
        // here is not the wearer's problem yet - they have not finished
        // speaking, and submit re-checks and re-activates - so it must not end
        // the session.
        let prepareAttempt: Promise<boolean> | undefined;
        const canonicalStart = spool?.start ?? start;
        if (canonicalStart.target && (canonicalStart.target.leaseEpoch !== this.#options.controllerLeaseEpoch ||
            canonicalStart.target.hostId !== this.#options.localHostId)) {
          throw new VoiceFailure("stale_lease", "Retained voice target has a stale controller lease");
        }
        if (canonicalStart.target) {
        const session = canonicalStart.target.provider === "window" ? undefined
          : this.#options.promptAdapters?.find(
            (candidate) => candidate.provider === canonicalStart.target!.provider);
        const viaWindow = this.#options.promptAdapters?.find(
          (candidate) => candidate.provider === "window");
        const adapter = session ?? viaWindow;
        const deliveryTarget = canonicalStart.target.provider === "window"
          ? canonicalStart.target.sessionId
          : session ? canonicalStart.target.sessionId : canonicalStart.target.provider;
        // A window target names the provider in `sessionId`: the device puts
        // the literal "window" in `provider` to say how the text is delivered,
        // and the provider it belongs to - "claude" or "codex" - underneath.
        // Reading `provider` alone therefore asked to focus a provider that
        // does not exist, and no conversation was ever opened.
        const provider = canonicalStart.target.provider === "window"
          ? canonicalStart.target.sessionId : canonicalStart.target.provider;
        // Provider adapters can prepare their own writable session. Window
        // delivery must not navigate the conversation again: the Watch's task
        // tap already did that, and Claude's Windows UIA route opens Search.
        // Repeating it at every voice.start could leave the Search palette over
        // the prompt and make the later paste land in the wrong field.
          prepareAttempt = (async () => {
          const startedAt = (this.#options.now ?? (() => performance.now()))();
          try {
            // No conversation id means the wearer did not explicitly choose a
            // task. Raise the application through the window adapter and keep
            // whichever conversation is already active instead of replacing it
            // with the newest discovered task.
            // A DSH target names its exact task in `sessionId`; the Watch may
            // omit `conversationId` for it. Forward that task so the runtime
            // never substitutes its newest discovered DSH conversation.
            if ((canonicalStart.target!.provider !== "window" ||
                 canonicalStart.target!.conversationId !== undefined) &&
                await this.#options.prepareConversation?.(
                  provider, canonicalStart.target!.provider === "dsh"
                    ? canonicalStart.target!.conversationId ?? canonicalStart.target!.sessionId
                    : canonicalStart.target!.conversationId)) {
              this.#timing(provider, "prepare_conversation", startedAt, "ok");
              return true;
            }
            // An explicit task is owned by the shared focus coordinator. If it
            // was superseded or could not be restored, an uncoordinated provider
            // fallback would steal focus back to the obsolete task. Fail closed;
            // only targetless dictation may raise the provider application.
            if (canonicalStart.target!.conversationId !== undefined) {
              this.#timing(provider, "prepare_conversation", startedAt, "failed");
              return false;
            }
            await adapter?.prepareTarget?.(deliveryTarget);
            this.#timing(provider, "prepare_conversation", startedAt, "ok");
            return true;
          } catch (error) {
            this.#timing(provider, "prepare_conversation", startedAt, "failed");
            throw error;
          }
          })().catch(() => false);
        }
        const sink = await this.#options.createSink(canonicalStart, context);
        const receiver = new VoicePcmSessionReceiver(sink, this.#options.now,
          this.#options.onProcessingSettled, this.#options.onUploadMeasured, spool);
        this.#receivers.set(context.watchSessionId, {
          receiver, start: canonicalStart, transportKind: context.transportKind ?? "wifi",
          ...(prepareAttempt ? { prepareAttempt } : {}),
          ...(canonicalStart.target ? { submitTarget: canonicalStart.target } : {}),
        });
        return await receiver.start(canonicalStart);
      } catch (error) {
        await spool?.close().catch(() => undefined);
        throw error;
      }
    }

    const entry = this.#receivers.get(context.watchSessionId);
    if (!entry) throw new VoiceFailure("invalid_request", "No active Wi-Fi voice session");
    const receiver = entry.receiver;
    if (type === "voice.chunk") {
      const chunk = parseChunk(payload);
      return receiver.chunk({
        type: "voice.chunk", voiceSessionId: chunk.voiceSessionId,
        sequence: chunk.sequence, bytes: Buffer.from(chunk.pcmBase64, "base64"),
      });
    }
    if (type === "voice.finish") return receiver.finish(parseFinish(payload));
    if (type === "voice.status") return receiver.status(parseStatus(payload));
    if (type === "voice.cancel") return receiver.cancel(parseCancel(payload));

    const submit = parseSubmit(payload);
    if (submit.voiceSessionId !== entry.start.voiceSessionId ||
        submit.target.leaseEpoch !== this.#options.controllerLeaseEpoch ||
        submit.target.hostId !== this.#options.localHostId) {
      throw new VoiceFailure("stale_lease", "Voice submit target has a stale controller lease");
    }
    if (entry.submitTarget && !sameVoiceTarget(submit.target, entry.submitTarget)) {
      throw new VoiceFailure("invalid_request", "Voice submit target does not match the first Input attempt");
    }
    const review = receiver.review;
    if (!review) throw new VoiceFailure("invalid_request", "Voice review is not complete");
    const prepared = !entry.prepareAttempt || await entry.prepareAttempt;
    const startTarget = entry.start.target;
    if (startTarget?.conversationId && this.#options.ensureConversation) {
      // Start preparation is best effort, not a permanent refusal. Each Input
      // retry must verify the same frozen task again; a recovered desktop may
      // now be available. A failed verification still forbids any paste.
      const provider = startTarget.provider === "window" ? startTarget.sessionId : startTarget.provider;
      const startedAt = (this.#options.now ?? (() => performance.now()))();
      const ensured = await this.#options.ensureConversation(provider, startTarget.conversationId);
      this.#timing(provider, "ensure_conversation", startedAt, ensured ? "ok" : "failed");
      if (!ensured) {
        throw new VoiceFailure("window_focus_changed",
          "The selected desktop task could not be restored.", "conversation_not_focused");
      }
    } else if (!prepared) {
      throw new VoiceFailure("window_focus_changed",
        "The selected desktop task could not be focused.", "conversation_not_focused");
    }
    const sessionAdapter = this.#options.promptAdapters?.find(
      (candidate) => candidate.provider === submit.target.provider);
    // A provider with no session-input channel still has a desktop application,
    // and that is where the Watch was always going to put the text. Claude has
    // no channel at all, so a session target for it could only ever be refused -
    // and it is exactly what the Watch falls back to before the first snapshot
    // carrying `activeWindow` arrives, which made the first dictation of every
    // session fail while every later one worked.
    const windowAdapter = this.#options.promptAdapters?.find(
      (candidate) => candidate.provider === "window");
    const adapter = sessionAdapter ?? windowAdapter;
    // Which target was refused is the whole question when a submit fails, and it
    // was previously absent from the failure: every cause reported the same
    // sentence, so the Watch and the log agreed only on "it did not work".
    if (!adapter) {
      throw new VoiceFailure("target_not_writable", "Voice target session is not writable",
        `no adapter for provider=${submit.target.provider}`);
    }
    // The window adapter addresses an application, not a session id, so a
    // rerouted target is named by its provider.
    const deliveryTarget = sessionAdapter ? submit.target.sessionId : submit.target.provider;
    // A window target addresses the desktop, not a provider session, so there is
    // no SessionState to look up and no write-ownership question to answer. The
    // helper decides at delivery time whether that window is still the one the
    // Watch showed, which is the only check that can be accurate by then.
    if (submit.target.provider !== "window" && sessionAdapter) {
      const target = this.#options.getSessions().find((session) => sameTarget(session, submit.target));
      if (!target || (!canWriteSession(target) &&
          !(sessionAdapter.canResumeObserved && target.connectivity !== "offline"))) {
        throw new VoiceFailure("target_not_writable", "Voice target session is not writable",
          `provider=${submit.target.provider} sessionKnown=${target ? "yes" : "no"}`);
      }
    }
    entry.submitTarget ??= submit.target;
    const deliveryContextTarget = entry.start.target?.conversationId
      ? { ...submit.target, conversationId: entry.start.target.conversationId }
      : submit.target;
    // Whatever produced the review, nothing with a control character or a line
    // break is handed to a destination: see sanitizeDictationText.
    const deliveredText = sanitizeDictationText(review.refinedText);
    if (deliveredText.length === 0) {
      throw new VoiceFailure("invalid_request", "Voice review has no deliverable text");
    }
    entry.submitAttempt ??= adapter.submitText(deliveryTarget, deliveredText, {
      voiceSessionId: submit.voiceSessionId,
      target: deliveryContextTarget,
    });
    const submitStartedAt = (this.#options.now ?? (() => performance.now()))();
    const submittedResult = await entry.submitAttempt;
    this.#timing(submit.target.provider === "window" ? submit.target.sessionId : submit.target.provider,
      "submit_text", submitStartedAt, submittedResult ? "ok" : "failed");
    if (!submittedResult) throw new VoiceFailure("provider_rejected", "Provider did not acknowledge voice input");
    return {
      status: "submitted", nextSequence: 0, acceptedBytes: 0,
      creditBytes: 16 * 1_024, review,
    };
  }
}

function sameVoiceTarget(left: NonNullable<VoicePcmStart["target"]>,
                         right: NonNullable<VoicePcmStart["target"]>): boolean {
  return left.hostId === right.hostId && left.provider === right.provider &&
    left.sessionId === right.sessionId && left.leaseEpoch === right.leaseEpoch;
}

function sameVoiceAudioIdentity(left: VoicePcmStart, right: VoicePcmStart): boolean {
  return left.voiceSessionId === right.voiceSessionId && left.format === right.format &&
    left.sampleRate === right.sampleRate && left.channels === right.channels &&
    left.frameDurationMs === right.frameDurationMs && left.preSkip === right.preSkip;
}

export class InMemoryVoicePcmSink implements VoicePcmSink {
  #chunks: Uint8Array[] = [];
  #summary: { readonly totalBytes: number; readonly audioSha256: string } | null = null;
  #aborted = false;
  readonly #review: VoiceReviewResult | undefined;

  constructor(review?: VoiceReviewResult) {
    this.#review = review;
  }

  start(): void {
    this.#chunks = [];
    this.#summary = null;
    this.#aborted = false;
  }

  write(bytes: Uint8Array): void {
    if (this.#aborted || this.#summary) throw new Error("Voice loopback sink is closed");
    this.#chunks.push(bytes.slice());
  }

  finish(summary: { readonly totalBytes: number; readonly audioSha256: string }): VoiceReviewResult | undefined {
    if (this.#aborted) throw new Error("Voice loopback sink is aborted");
    this.#summary = summary;
    return this.#review;
  }

  abort(): void {
    this.#aborted = true;
    this.#chunks = [];
    this.#summary = null;
  }

  get bytes(): Uint8Array { return Buffer.concat(this.#chunks); }
  get summary(): { readonly totalBytes: number; readonly audioSha256: string } | null { return this.#summary; }
}
