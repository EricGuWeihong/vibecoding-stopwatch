import { createHash, randomBytes } from "node:crypto";

import {
  canonicalizeBridgeJson,
  createBridgeEnvelope,
  decodeBridgeEnvelope,
  encodeBridgeEnvelope,
  EnvelopeReplayGuard,
  inspectBridgeEnvelopeIdentity,
  SESSION_NONCE_PATTERN,
  UnsupportedEnvelopeVersionError,
  type BridgeEnvelope,
  type BridgeMessageType,
} from "../protocol/bridge-envelope.ts";
import { isMutatingWatchCommand, isWatchCommand, type WatchCommand } from "../protocol/watch-command.ts";
import type { WatchDataSnapshot } from "../../../shared/watch-ui/snapshot.ts";
import type { VoicePcmAck } from "../voice/pcm-session.ts";
import type { VoiceRequestType } from "../voice/wifi-voice-session.ts";
import { voiceErrorCode, voiceErrorDetail, type VoiceErrorCode } from "../voice/voice-failure.ts";

export type VoiceExchangeResult = VoicePcmAck | {
  readonly status: "rejected";
  readonly reason: "unsupported" | "invalid_voice" | "stale_lease" | "target_unavailable";
  /**
   * Additive field. Firmware built before it existed ignores unknown response
   * keys, so it needs no protocol version bump and does not strand a flashed
   * Watch; newer firmware renders it instead of a generic failure screen.
   */
  readonly errorCode?: VoiceErrorCode;
};

export interface WatchCommandResult {
  readonly status: "accepted" | "rejected";
  /**
   * `stale`: the question/request the Watch acted on is no longer the one the
   * desktop holds. Firmware does not parse `reason`, so a new value is additive.
   */
  readonly reason?: "unsupported" | "invalid_command" | "stale_lease" | "provider_unavailable" | "stale";
  /**
   * What an accepted command actually achieved, when "accepted" alone would
   * overstate it. Additive, like `errorCode` above: firmware built before it
   * existed ignores unknown response keys, so no version bump and no stranded
   * Watch. Currently only `app_focused` - the session's application was raised
   * but the conversation inside it was not switched.
   */
  readonly outcome?: "app_focused";
}

export interface WatchExchangeContext {
  readonly watchSessionId: string;
  readonly transportLeaseEpoch: number;
  /**
   * The link that carried this exchange. Optional for direct callers and older
   * tests; network servers always supply it so BLE-only recovery never disturbs
   * a healthy Wi-Fi session.
   */
  readonly transportKind?: "wifi" | "ble";
}

export interface WatchExchangeServiceOptions {
  readonly resolveAuthKey: (sessionId: string) => Uint8Array | null | Promise<Uint8Array | null>;
  readonly loadSnapshot: (context: WatchExchangeContext) => Promise<WatchDataSnapshot>;
  readonly handleCommand?: (command: WatchCommand, context: WatchExchangeContext) => Promise<WatchCommandResult>;
  readonly handleVoice?: (type: VoiceRequestType, payload: unknown,
                          context: WatchExchangeContext) => Promise<VoicePcmAck>;
  readonly onVoiceDiagnostic?: (event: {
    readonly stage: VoiceRequestType;
    readonly category: "stale_lease" | "target_unavailable" | "sink_start" | "sink_write" |
      "sink_finish" | "session_timeout" | "invalid_voice";
    readonly code?: VoiceErrorCode;
    readonly detail?: string;
  }) => void;
  // Every rejection below leaves the wire response as an indistinguishable bare
  // 401 on purpose, which also made "AUTH ERROR" on the Watch impossible to
  // diagnose from the desktop. This reports the reason locally without
  // weakening the response, and never carries the session id or the auth key.
  //
  // `session_required` and `stale_timestamp` are the two exceptions: the request
  // was authentic, so the Watch is told - in a signed `error` envelope - to open
  // a new session with `hello`. `unsupported_version` means firmware that
  // predates this envelope version; its detail says to update the Watch.
  readonly onExchangeRejected?: (event: {
    readonly reason: "malformed_envelope" | "unsupported_version" | "unpaired_session" |
      "authentication_failed" | "replay_rejected" | "session_required" | "stale_timestamp";
    readonly detail?: string;
  }) => void;
  readonly now?: () => Date;
  readonly maxEnvelopeBytes?: number;
  /**
   * Upper bound on remembered mutating commands. An entry is forgotten once the
   * command it describes can no longer pass the freshness check, so the ledger
   * only fills - and then fails closed - under a burst of that many mutations
   * inside one freshness window.
   */
  readonly maxRememberedMutations?: number;
  /**
   * Largest accepted distance between the Bridge clock and the timestamp of an
   * envelope inside a session. The Watch stamps envelopes from the Bridge time
   * it was given in `hello.ack`, so this does not depend on the Watch clock
   * being set.
   */
  readonly maxClockSkewMs?: number;
  /**
   * The same bound for envelopes that change something on the desktop or decide
   * an approval - every `command`, and `voice.submit` - and for the `createdAt`
   * of a command. Deliberately much tighter: see DEFAULT_MAX_MUTATION_SKEW_MS.
   */
  readonly maxMutationSkewMs?: number;
  /** Injectable so Windows-only BLE poll negotiation is deterministic in tests. */
  readonly platform?: NodeJS.Platform;
  /**
   * Counter the snapshot source advances whenever something worth waking the
   * Watch for changed (the runtime passes the source's urgent version, so a
   * moved timestamp or quota does not ring). Together with `ringDoorbell` it
   * lets the Bridge tell a Watch that declared the `doorbell` capability to
   * poll now instead of at its next interval.
   */
  readonly snapshotVersion?: () => number;
  /**
   * Writes the BLE doorbell frame. Resolves true once the Watch acknowledged the
   * write, null when it skipped the write because `stillNeeded` (checked once
   * the link is free) returned false. Never called for a Watch that did not
   * declare the capability: older firmware answers an unknown frame with a GATT
   * error, which recycles the link.
   */
  readonly ringDoorbell?: (stillNeeded?: () => boolean) => Promise<boolean | null>;
  /**
   * True while doorbells must not be rung (a voice upload owns the link). Call
   * `notifySnapshotChanged()` once it turns false: a change that arrived
   * meanwhile is rung then.
   */
  readonly doorbellHeld?: () => boolean;
  /**
   * Regular BLE poll interval offered to a doorbell Watch once a doorbell was
   * seen to wake it (until doorbells fail repeatedly).
   */
  readonly doorbellPollMs?: number;
  /** At most one doorbell per this many milliseconds. */
  readonly doorbellThrottleMs?: number;
  /**
   * Bridge features the Watch may rely on (for example `notice.read`). Sent with
   * every full snapshot, outside the revision; firmware ignores unknown keys.
   */
  readonly bridgeCapabilities?: readonly string[];
}

/** Consecutive doorbell failures after which the Watch is told to poll quickly again. */
const DOORBELL_FAILURES_TO_FALL_BACK = 3;
/** A doorbell Watch that has not polled over BLE for this long is no longer rung. */
const DOORBELL_WATCH_EXPIRY_MS = 30_000;
/**
 * A rung Watch that has not polled within this long missed the doorbell: one
 * failure, and one retry (it may have been mid-exchange).
 */
const DOORBELL_ANSWER_MS = 1_500;
/** Poll interval for a Windows BLE Watch whose doorbell is not known to work. */
const FAST_BLE_POLL_MS = 2_000;
/**
 * A poll this much sooner than the Watch's interval was woken by the doorbell.
 * The Watch waits its interval after receiving a response, so a regular poll
 * arrives no sooner than that interval after the previous request.
 */
const EARLY_POLL_MARGIN_MS = 250;

interface DoorbellWatch {
  servedVersion: number | undefined;
  lastPollAt: number;
  /**
   * The interval the Watch is waiting between polls: the last nextPollMs it was
   * sent (only "unchanged" responses carry one). Assumed to be the fast poll
   * until one is sent - the firmware default is longer.
   */
  pollMs: number;
  /** A doorbell was seen to wake this Watch since the last fallback. */
  loopObserved: boolean;
  /** Consecutive doorbells this Watch did not answer. */
  failures: number;
  /** Time of the doorbell still waiting for this Watch's poll. */
  awaitingRingAt: number | null;
  /**
   * Last exchange other than a snapshot poll from this Watch. One busy with commands
   * or voice (status polls continue after the upload) does not snapshot-poll by
   * design, so not answering a doorbell then is not a failure.
   */
  lastActivityAt: number;
}

function requestsDoorbell(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const capabilities = (payload as { readonly capabilities?: unknown }).capabilities;
  return Array.isArray(capabilities) && capabilities.length <= 16 && capabilities.includes("doorbell");
}

interface CommandExecutionEntry {
  readonly fingerprint: string;
  readonly result: Promise<WatchCommandResult>;
  /** After this instant the same command would fail the freshness check anyway. */
  readonly expiresAtMs: number;
}

/**
 * One envelope session per paired Watch, opened by `hello`.
 *
 * The nonce is fresh random for every `hello` and lives only in memory, so a
 * Bridge restart invalidates every envelope captured before it: nothing signed
 * for an earlier session can match the nonce of a later one. The lease epoch is
 * pinned as well, so a session cannot be carried across a Watch transport
 * change or reboot.
 */
interface EnvelopeSession {
  readonly nonce: string;
  readonly leaseEpoch: number;
}

export type WatchExchangeRejectionReason =
  "malformed_envelope" | "unsupported_version" | "unpaired_session" | "authentication_failed" | "replay_rejected";

/**
 * Thrown by `exchange()` when the request itself is refused before any handler
 * runs: it could not be parsed, came from an unpaired session, failed its tag,
 * or was a replay. A transport can tell these apart from an internal failure
 * while serving an authenticated Watch - a snapshot source throwing, say -
 * which surfaces as an ordinary error and says nothing about the peer.
 *
 * The wire response stays the same for all of them; the reason is for local
 * accounting (rate limiting, diagnostics) and never carries the session id,
 * the key or any payload.
 */
export class WatchExchangeRejection extends Error {
  readonly reason: WatchExchangeRejectionReason;

  constructor(reason: WatchExchangeRejectionReason, message: string) {
    super(message);
    this.name = "WatchExchangeRejection";
    this.reason = reason;
  }
}

export const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60_000;
/**
 * How old an acting request may be.
 *
 * Whoever relays the link - trivially so on BLE, where the helper only moves
 * bytes - can withhold one request. The Watch gives up after 10 to 15 seconds
 * and tells the wearer the action failed; the relay can still deliver the
 * request afterwards, and it is perfectly authentic: right session, highest
 * sequence, valid tag. Only its age gives it away. Under the general
 * five-minute window an approval or an Enter could therefore take effect
 * minutes after the wearer was told it had not, and had moved on.
 *
 * Thirty seconds is as tight as an honest link allows with margin: the Watch
 * clock trails the Bridge by the transit time of `hello.ack`, the stamp is
 * truncated to a second, and a request sent over a congested BLE link can
 * itself take several seconds. A request that misses the window is answered
 * `session_required`; the Watch then re-synchronises with `hello` and sends
 * the action once more with a new stamp, so honest clock drift costs one round
 * trip, never the action. The window does not close the gap completely - a
 * request withheld for less than thirty seconds still lands - so the handlers
 * behind it are idempotent per object (approval request, voice session,
 * delivered draft) as well.
 */
export const DEFAULT_MAX_MUTATION_SKEW_MS = 30_000;
const MUTATION_RETENTION_MARGIN_MS = 60_000;

function helloWatchNonce(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const nonce = (payload as { readonly watchNonce?: unknown }).watchNonce;
  return typeof nonce === "string" && SESSION_NONCE_PATTERN.test(nonce) ? nonce : null;
}

function commandFingerprint(command: WatchCommand, context: WatchExchangeContext): string {
  const actionFields = command.action === "approval.respond"
    ? [command.requestId, command.decision]
    : command.action === "turn.interrupt" ? [command.turnId]
      : command.action === "desktop.session.focus" ? [command.source, command.sourceId]
        : command.action === "desktop.input.clear" || command.action === "desktop.input.submit"
          ? [command.voiceSessionId ?? ""]
          : command.action === "question.answer" ? [command.requestId, JSON.stringify(command.answers)]
            : command.action === "notice.read" ? [command.kind]
              : [];
  return JSON.stringify([
    context.watchSessionId, context.transportLeaseEpoch,
    command.protocolVersion, command.createdAt, command.action,
    command.target.hostId, command.target.provider, command.target.sessionId, command.target.leaseEpoch,
    ...actionFields,
  ]);
}

const SNAPSHOT_REVISION_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

function requestedSnapshotRevision(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const revision = (payload as { readonly knownRevision?: unknown }).knownRevision;
  return typeof revision === "string" && SNAPSHOT_REVISION_PATTERN.test(revision) ? revision : null;
}

function snapshotRevision(snapshot: WatchDataSnapshot): string {
  // generatedAt describes when discovery ran, not whether anything visible or
  // actionable changed. Including it would defeat the validator every refresh.
  const { generatedAt: _generatedAt, ...semanticSnapshot } = snapshot;
  return createHash("sha256")
    .update(canonicalizeBridgeJson(semanticSnapshot))
    .digest("base64url");
}

function voiceFailureCategory(message: string): Parameters<NonNullable<WatchExchangeServiceOptions["onVoiceDiagnostic"]>>[0]["category"] {
  if (/stale controller lease|controller Watch/u.test(message)) return "stale_lease";
  if (/target|writable/u.test(message)) return "target_unavailable";
  if (/sink start/u.test(message)) return "sink_start";
  if (/sink write/u.test(message)) return "sink_write";
  if (/sink finish/u.test(message)) return "sink_finish";
  if (/timeout/u.test(message)) return "session_timeout";
  return "invalid_voice";
}

/**
 * Seed for outgoing response sequences.
 *
 * The Watch keeps the highest response sequence it has accepted in RAM and
 * rejects anything at or below it as a replay - which it surfaces as a sticky
 * AUTH ERROR. Counting from 1 on every Bridge start therefore locked out any
 * device that had already been talking to an earlier run, until the device
 * itself was rebooted. Seeding from the wall clock makes each run start above
 * the previous one. Seconds keep the value inside the uint32 the firmware
 * parses it into, with room left to keep incrementing for years.
 */
export function initialResponseSequence(now: () => number = Date.now): number {
  return Math.floor(now() / 1000);
}

export class WatchExchangeService {
  readonly #options: WatchExchangeServiceOptions;
  readonly #replayGuard = new EnvelopeReplayGuard();
  readonly #sessions = new Map<string, EnvelopeSession>();
  readonly #nextSequence = new Map<string, number>();
  readonly #commandExecutions = new Map<string, CommandExecutionEntry>();
  readonly #maxRememberedMutations: number;
  readonly #maxClockSkewMs: number;
  readonly #maxMutationSkewMs: number;
  readonly #initialSequence: number;
  readonly #doorbellWatches = new Map<string, DoorbellWatch>();
  #lastRingAt = Number.NEGATIVE_INFINITY;
  #ringing = false;
  #ringTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #answerTimers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: WatchExchangeServiceOptions) {
    this.#options = options;
    this.#maxRememberedMutations = options.maxRememberedMutations ?? 4_096;
    if (!Number.isSafeInteger(this.#maxRememberedMutations) || this.#maxRememberedMutations <= 0) {
      throw new Error("maxRememberedMutations must be a positive integer");
    }
    this.#maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
    if (!Number.isSafeInteger(this.#maxClockSkewMs) || this.#maxClockSkewMs < 1_000) {
      throw new Error("maxClockSkewMs must be at least one second");
    }
    this.#maxMutationSkewMs = Math.min(options.maxMutationSkewMs ?? DEFAULT_MAX_MUTATION_SKEW_MS,
      this.#maxClockSkewMs);
    if (!Number.isSafeInteger(this.#maxMutationSkewMs) || this.#maxMutationSkewMs < 1_000) {
      throw new Error("maxMutationSkewMs must be at least one second");
    }
    // Firmware treats a nextPollMs outside 2000..60000 as an invalid snapshot.
    const pollMs = options.doorbellPollMs;
    if (pollMs !== undefined && (!Number.isSafeInteger(pollMs) || pollMs < 2_000 || pollMs > 60_000)) {
      throw new Error("doorbellPollMs must be an integer between 2000 and 60000");
    }
    this.#initialSequence = initialResponseSequence(
      options.now ? () => options.now!().getTime() : Date.now,
    );
  }

  async exchange(bytes: Uint8Array, transportKind: "wifi" | "ble" = "wifi"): Promise<Uint8Array> {
    const report = this.#options.onExchangeRejected;
    let identity;
    try {
      identity = inspectBridgeEnvelopeIdentity(bytes, this.#options.maxEnvelopeBytes);
    } catch (error) {
      const reason = error instanceof UnsupportedEnvelopeVersionError ? "unsupported_version" : "malformed_envelope";
      const detail = error instanceof Error ? error.message : "unparsable envelope";
      report?.({ reason, detail });
      throw new WatchExchangeRejection(reason, detail);
    }
    const authKey = await this.#options.resolveAuthKey(identity.sessionId);
    if (!authKey) {
      report?.({ reason: "unpaired_session" });
      throw new WatchExchangeRejection("unpaired_session", "Watch session is not paired");
    }
    let request;
    try {
      request = decodeBridgeEnvelope(bytes, authKey, this.#options.maxEnvelopeBytes);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "envelope rejected";
      report?.({ reason: "authentication_failed", detail });
      throw new WatchExchangeRejection("authentication_failed", detail);
    }
    const nowMs = this.#now().getTime();
    const rejectReplay = (): never => {
      report?.({ reason: "replay_rejected",
        detail: `sequence=${request.sequence} leaseEpoch=${request.leaseEpoch}` });
      throw new WatchExchangeRejection("replay_rejected", "Bridge envelope replay rejected");
    };

    if (request.messageType === "hello") {
      // `hello` is the only request accepted outside a session, and the only
      // thing it can do is open one. Replaying a captured `hello` yields a
      // session whose nonce the replayer cannot use: every later envelope has
      // to carry that nonce under a tag only the paired Watch can compute.
      const watchNonce = helloWatchNonce(request.payload);
      if (request.sessionNonce !== undefined || watchNonce === null) {
        report?.({ reason: "malformed_envelope", detail: "hello must carry a watchNonce and no sessionNonce" });
        throw new WatchExchangeRejection("malformed_envelope", "Bridge hello is malformed");
      }
      if (!this.#replayGuard.accept(request)) rejectReplay();
      const session: EnvelopeSession = {
        nonce: randomBytes(16).toString("base64url"),
        leaseEpoch: request.leaseEpoch,
      };
      this.#sessions.set(request.sessionId, session);
      return encodeBridgeEnvelope(this.#response(request, "hello.ack", {
        protocolVersion: request.protocolVersion,
        capabilities: [
          "snapshot", "command",
          ...(this.#options.handleVoice ? ["voice-pcm"] : []),
          "fragmentation", "hmac-sha256", "session-nonce",
        ],
        // Echoed inside the signed payload: the Watch accepts this session only
        // if it answers the nonce of the `hello` it just sent.
        watchNonce,
        sessionNonce: session.nonce,
        // The Watch stamps later envelopes from this value plus its own
        // monotonic clock, so freshness never depends on the Watch RTC.
        bridgeTime: Math.floor(nowMs / 1000),
        maxClockSkewSeconds: Math.floor(this.#maxClockSkewMs / 1000),
      }, authKey));
    }

    // Replay before session. Everything below this line answers the request
    // with something signed, and a request this process has already seen - and
    // possibly executed - must not be able to obtain a signed "not executed".
    if (!this.#replayGuard.accept(request)) rejectReplay();
    // `session_required` names the exact request it refuses by that request's
    // tag, so it cannot be moved to another request even if the Watch were ever
    // to reuse a request id.
    const sessionRequired = (): Uint8Array => encodeBridgeEnvelope(this.#response(
      request, "error", { code: "session_required", request: request.authTag }, authKey));
    const session = this.#sessions.get(request.sessionId);
    if (!session || request.sessionNonce !== session.nonce || request.leaseEpoch !== session.leaseEpoch) {
      // Authentic, but signed for a session this process never issued: a Bridge
      // restart, a Watch transport change, or a replay of an old capture. None
      // of them reaches a handler; an honest Watch re-opens with `hello`.
      report?.({ reason: "session_required",
        detail: session ? "envelope is bound to a different session" : "no session is open for this Watch" });
      return sessionRequired();
    }
    // A voice.start that names a target brings that conversation forward, so a
    // withheld one would move the desktop late: it gets the acting window too.
    const startsTargeted = request.messageType === "voice.start" &&
      typeof request.payload === "object" && request.payload !== null &&
      (request.payload as { readonly target?: unknown }).target !== undefined;
    const acting = request.messageType === "command" || request.messageType === "voice.submit" || startsTargeted;
    const allowedSkewMs = acting ? this.#maxMutationSkewMs : this.#maxClockSkewMs;
    if (!this.#fresh(request.timestamp, nowMs, allowedSkewMs)) {
      // The sequence is already consumed, so this envelope cannot be retried as
      // it is. The Watch re-synchronises its time base with a new `hello` and
      // builds the request again with a new stamp.
      report?.({ reason: "stale_timestamp", detail: `allowedSkewMs=${allowedSkewMs}` });
      this.#sessions.delete(request.sessionId);
      return sessionRequired();
    }
    const context: WatchExchangeContext = {
      watchSessionId: request.sessionId,
      transportLeaseEpoch: request.leaseEpoch,
      transportKind,
    };
    const doorbellWatch = this.#doorbellWatches.get(request.sessionId);
    if (doorbellWatch && request.messageType !== "snapshot.request") doorbellWatch.lastActivityAt = this.#nowMs();

    let messageType: BridgeMessageType;
    let payload: unknown;
    if (request.messageType === "snapshot.request") {
      messageType = "snapshot";
      const snapshot = await this.#options.loadSnapshot(context);
      // Read right after the cached load: loading itself may fold the current
      // approval or question in, and the Watch is being served exactly that.
      const version = this.#options.snapshotVersion?.();
      const revision = snapshotRevision(snapshot);
      const knownRevision = requestedSnapshotRevision(request.payload);
      const doorbell = this.#noteDoorbellPoll(request.sessionId, transportKind, request.payload, version);
      const nextPollMs = transportKind !== "ble" ? undefined
        : doorbell?.loopObserved ? this.#options.doorbellPollMs ?? 5_000
          : doorbell || (this.#options.platform ?? process.platform) === "win32" ? FAST_BLE_POLL_MS : undefined;
      const capabilities = this.#options.bridgeCapabilities ?? [];
      // Only an "unchanged" response carries nextPollMs; a full snapshot leaves
      // the Watch on the interval it was last sent.
      if (doorbell && knownRevision === revision && nextPollMs !== undefined) doorbell.pollMs = nextPollMs;
      payload = knownRevision === revision
        ? {
            status: "unchanged",
            revision,
            controllerLeaseEpoch: snapshot.controllerLeaseEpoch,
            ...(nextPollMs !== undefined ? { nextPollMs } : {}),
          }
        : { ...snapshot, revision, ...(capabilities.length > 0 ? { bridgeCapabilities: [...capabilities] } : {}) };
    } else if (request.messageType === "command") {
      messageType = "command.ack";
      if (!isWatchCommand(request.payload) ||
          !this.#fresh(request.payload.createdAt, nowMs, this.#maxMutationSkewMs)) {
        // A command is only as fresh as its own `createdAt`: without this an
        // old command could be re-wrapped in a new envelope, and the mutation
        // ledger could never safely forget anything. The firmware stamps both
        // from one clock reading, so an honest command never fails here alone.
        payload = { status: "rejected", reason: "invalid_command" } satisfies WatchCommandResult;
      } else if (!this.#options.handleCommand) {
        payload = { status: "rejected", reason: "unsupported" } satisfies WatchCommandResult;
      } else {
        payload = isMutatingWatchCommand(request.payload)
          ? await this.#executeMutation(request.payload, context, nowMs)
          : await this.#options.handleCommand(request.payload, context);
      }
    } else if (["voice.start", "voice.chunk", "voice.finish", "voice.status", "voice.cancel", "voice.submit"].includes(request.messageType)) {
      messageType = "voice.ack";
      if (!this.#options.handleVoice) {
        // Without this the entire "voice was never wired up" case is silent on
        // the desktop and indistinguishable on the Watch from a cloud failure.
        this.#options.onVoiceDiagnostic?.({
          stage: request.messageType as VoiceRequestType,
          category: "invalid_voice",
          code: "voice_unsupported",
          detail: "no voice handler is registered on this Bridge",
        });
        payload = { status: "rejected", reason: "unsupported",
          errorCode: "voice_unsupported" } satisfies VoiceExchangeResult;
      } else {
        try {
          payload = await this.#options.handleVoice(
            request.messageType as VoiceRequestType, request.payload, context);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          const category = voiceFailureCategory(message);
          const code = voiceErrorCode(error);
          const detail = voiceErrorDetail(error);
          this.#options.onVoiceDiagnostic?.({
            stage: request.messageType as VoiceRequestType,
            category,
            ...(code ? { code } : {}),
            // Fall back to the raw message: without it an error thrown as a
            // plain Error reports nothing but the generic category.
            ...(detail || message ? { detail: detail || message } : {}),
          });
          const reason = category === "stale_lease" ? "stale_lease"
            : category === "target_unavailable" ? "target_unavailable"
              : "invalid_voice";
          payload = { status: "rejected", reason,
            ...(code ? { errorCode: code } : {}) } satisfies VoiceExchangeResult;
        }
      }
    } else {
      messageType = "error";
      payload = { code: "unsupported_message" };
    }

    return encodeBridgeEnvelope(this.#response(request, messageType, payload, authKey, session.nonce));
  }

  #now(): Date {
    return (this.#options.now ?? (() => new Date()))();
  }

  #fresh(timestamp: string, nowMs: number, allowedSkewMs: number): boolean {
    const instant = Date.parse(timestamp);
    return Number.isFinite(instant) && Math.abs(nowMs - instant) <= allowedSkewMs;
  }

  #nowMs(): number {
    return this.#now().getTime();
  }

  /**
   * Records what a doorbell Watch was just served, and whether this poll
   * answered a doorbell. Returns the Watch's doorbell state, or null when this
   * poll does not come from a doorbell Watch over BLE.
   */
  #noteDoorbellPoll(watchSessionId: string, transportKind: "wifi" | "ble", payload: unknown,
                    version: number | undefined): DoorbellWatch | null {
    if (transportKind !== "ble" || !this.#options.ringDoorbell || !requestsDoorbell(payload)) {
      this.#doorbellWatches.delete(watchSessionId);
      return null;
    }
    const now = this.#nowMs();
    const watch = this.#doorbellWatches.get(watchSessionId) ?? {
      servedVersion: version, lastPollAt: now, pollMs: FAST_BLE_POLL_MS,
      loopObserved: false, failures: 0, awaitingRingAt: null, lastActivityAt: Number.NEGATIVE_INFINITY,
    };
    if (watch.awaitingRingAt !== null && now - watch.awaitingRingAt <= DOORBELL_ANSWER_MS) {
      // Polled soon after the doorbell. Only a poll that came earlier than its
      // interval proves the doorbell woke it; one that was due anyway proves
      // nothing either way.
      if (now - watch.lastPollAt < watch.pollMs - EARLY_POLL_MARGIN_MS) {
        watch.loopObserved = true;
        watch.failures = 0;
      }
      watch.awaitingRingAt = null;
    }
    watch.servedVersion = version;
    watch.lastPollAt = now;
    this.#doorbellWatches.set(watchSessionId, watch);
    return watch;
  }

  /** A doorbell this Watch did not answer (or that could not be written). */
  #doorbellMissed(watch: DoorbellWatch): void {
    watch.failures = Math.min(watch.failures + 1, 1_000);
    // Back to the fast poll until a doorbell is again seen to wake it.
    if (watch.failures >= DOORBELL_FAILURES_TO_FALL_BACK) watch.loopObserved = false;
  }

  #doorbellHeld(): boolean {
    try { return this.#options.doorbellHeld?.() === true; } catch { return false; }
  }

  /** Doorbell Watches served an older snapshot version than the current one. */
  #dueWatches(): DoorbellWatch[] {
    const version = this.#options.snapshotVersion?.();
    if (version === undefined || !this.#options.ringDoorbell) return [];
    const now = this.#nowMs();
    const due: DoorbellWatch[] = [];
    for (const [id, watch] of this.#doorbellWatches) {
      if (now - watch.lastPollAt > DOORBELL_WATCH_EXPIRY_MS) { this.#doorbellWatches.delete(id); continue; }
      if (watch.servedVersion !== version) due.push(watch);
    }
    return due;
  }

  /** True while some doorbell Watch was served an older snapshot than the current one. */
  #doorbellDue(): boolean {
    return this.#dueWatches().length > 0;
  }

  /**
   * The link the doorbell Watches were seen on is gone (BLE disconnect, helper
   * restart). What was learnt about them no longer applies; they re-register
   * with their next poll and start again on the fast poll.
   */
  forgetDoorbellWatches(): void {
    this.#doorbellWatches.clear();
    for (const timer of this.#answerTimers) clearTimeout(timer);
    this.#answerTimers.clear();
  }

  /**
   * Called by the snapshot source after an urgent part of what it serves
   * changed, and by the runtime when `doorbellHeld` stops holding. Rings the
   * doorbell (throttled) when a doorbell Watch holds an older snapshot. Never
   * throws and never delays the caller: a lost doorbell only means the Watch
   * learns at its regular poll, exactly as before doorbells existed.
   */
  notifySnapshotChanged(): void {
    if (this.#closed || this.#ringTimer || this.#doorbellHeld() || !this.#doorbellDue()) return;
    const wait = this.#lastRingAt + (this.#options.doorbellThrottleMs ?? 200) - this.#nowMs();
    if (wait > 0 || this.#ringing) {
      this.#ringTimer = setTimeout(() => {
        this.#ringTimer = null;
        this.notifySnapshotChanged();
      }, Math.max(wait, 50));
      this.#ringTimer.unref?.();
      return;
    }
    void this.#ring();
  }

  async #ring(allowRetry = true): Promise<void> {
    this.#ringing = true;
    this.#lastRingAt = this.#nowMs();
    let delivered: boolean | null = false;
    try {
      // Re-checked once the link is free: the Watch may have polled the change
      // meanwhile, and a doorbell then only costs it an empty exchange.
      delivered = await this.#options.ringDoorbell!(
        () => !this.#closed && !this.#doorbellHeld() && this.#doorbellDue(),
      ).catch(() => false);
    } finally {
      this.#ringing = false;
    }
    if (delivered === null || this.#closed) return;
    const targets = this.#dueWatches();
    if (!delivered) {
      for (const watch of targets) this.#doorbellMissed(watch);
      return;
    }
    const rungAt = this.#nowMs();
    for (const watch of targets) watch.awaitingRingAt = rungAt;
    // A doorbell acknowledged by GATT can still fail to wake the Watch (it
    // ignores one that lands while it receives a response). A Watch that did
    // not poll in time counts a failure; one retry covers the common case.
    const timer = setTimeout(() => {
      this.#answerTimers.delete(timer);
      if (this.#closed) return;
      const held = this.#doorbellHeld();
      let missed = false;
      for (const watch of targets) {
        if (watch.awaitingRingAt !== rungAt) continue; // Answered, or rung again since.
        watch.awaitingRingAt = null;
        // While voice owns the link, or the Watch is busy with other exchanges,
        // it does not snapshot-poll by design: no evidence either way.
        if (held || watch.lastActivityAt >= rungAt || ![...this.#doorbellWatches.values()].includes(watch)) continue;
        this.#doorbellMissed(watch);
        missed = true;
      }
      if (missed && allowRetry && !this.#ringing && !held && this.#doorbellDue()) void this.#ring(false);
    }, DOORBELL_ANSWER_MS);
    timer.unref?.();
    this.#answerTimers.add(timer);
  }

  close(): void {
    this.#closed = true;
    if (this.#ringTimer) clearTimeout(this.#ringTimer);
    this.#ringTimer = null;
    for (const timer of this.#answerTimers) clearTimeout(timer);
    this.#answerTimers.clear();
  }

  async #executeMutation(command: WatchCommand, context: WatchExchangeContext,
                         nowMs: number): Promise<WatchCommandResult> {
    const fingerprint = commandFingerprint(command, context);
    const existing = this.#commandExecutions.get(command.commandId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { status: "rejected", reason: "invalid_command" };
      return await existing.result;
    }
    // Forgetting an executed command makes it executable again if the Watch
    // retries it in a new envelope - but only while the retry would still be
    // accepted. A command is refused once its `createdAt` leaves the freshness
    // window, so an entry older than that window protects nothing and can go.
    // The ledger used to reject every new mutation from the 4,097th onwards
    // until the Bridge was restarted.
    if (this.#commandExecutions.size >= this.#maxRememberedMutations) {
      for (const [commandId, remembered] of this.#commandExecutions) {
        if (remembered.expiresAtMs <= nowMs) this.#commandExecutions.delete(commandId);
      }
      // Still full: that many mutations inside one window is not normal use.
      if (this.#commandExecutions.size >= this.#maxRememberedMutations) {
        return { status: "rejected", reason: "invalid_command" };
      }
    }

    const entry: CommandExecutionEntry = {
      fingerprint,
      result: Promise.resolve().then(() => this.#options.handleCommand!(command, context)).catch(() => ({
        status: "rejected", reason: "provider_unavailable",
      } satisfies WatchCommandResult)),
      // `createdAt` may sit up to one window ahead of this clock and is accepted
      // until one window behind it, hence two windows plus a margin.
      expiresAtMs: nowMs + 2 * this.#maxClockSkewMs + MUTATION_RETENTION_MARGIN_MS,
    };
    this.#commandExecutions.set(command.commandId, entry);
    return await entry.result;
  }

  #response(
    request: BridgeEnvelope,
    messageType: BridgeMessageType,
    payload: unknown,
    authKey: Uint8Array,
    sessionNonce?: string,
  ): BridgeEnvelope {
    const sequence = this.#nextSequence.get(request.sessionId) ?? this.#initialSequence;
    this.#nextSequence.set(request.sessionId, sequence + 1);
    return createBridgeEnvelope({
      messageType,
      requestId: request.requestId,
      sessionId: request.sessionId,
      ...(sessionNonce !== undefined ? { sessionNonce } : {}),
      sequence,
      leaseEpoch: request.leaseEpoch,
      timestamp: this.#now().toISOString(),
      payload,
    }, authKey);
  }
}

export const watchExchangeServiceTest = {
  requestedSnapshotRevision,
  snapshotRevision,
  voiceFailureCategory,
};
