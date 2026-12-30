import { createHash } from "node:crypto";

import { sanitizeDictationText } from "./dictation-text.ts";
import { VoiceFailure, type VoiceErrorCode } from "./voice-failure.ts";
import type { VoiceSpoolSession } from "./voice-spool.ts";

export const VOICE_PCM_SAMPLE_RATE = 16_000 as const;
export const VOICE_PCM_CHANNELS = 1 as const;
export const VOICE_PCM_BYTES_PER_SAMPLE = 2 as const;
export const VOICE_PCM_MAX_CHUNK_BYTES = 8 * 1_024;
// 256 was dimensioned for PCM, where a chunk fills the whole 8 KiB window and
// 256 of them cover VOICE_PCM_MAX_BYTES. Opus streams while the wearer is still
// speaking, so a chunk carries only what the encoder has finished - around 200
// bytes measured - and the count ran out after roughly 20 seconds of speech
// while the byte budget was barely touched, which is the "invalid voice chunk"
// a long recording hit. The byte cap is the duration limit; this bound only has
// to stop the sequence growing without bound. Kept in step with the Watch's
// kMaxVoiceChunks.
// Wire-level safety bound, not a recording-duration policy. One less than the
// uint32 maximum leaves room for the acknowledgement's nextSequence value.
export const VOICE_PCM_MAX_CHUNKS = 0xffff_fffe;
export const VOICE_PCM_WINDOW_BYTES = 16 * 1_024;
export const VOICE_PCM_MIN_BYTES = 8_000; // 250 ms
// Encoded Opus bytes cannot use the PCM minimum above. Real 2-3 second Watch
// recordings are typically 5.7-7.6 KiB and were rejected solely for remaining
// below the 8 KiB PCM threshold. This lower bound still excludes an Opus header
// with no meaningful packet data; silence/no-speech is decided by ASR.
export const VOICE_OPUS_MIN_BYTES = 512;
// The longest single recording the Bridge accepts. Every accepted byte is also
// written to the private spool so an interrupted upload can resume, which makes
// this the size of the largest raw-audio file one session can leave on disk -
// previously the uint32 wire bound, 4 GiB.
export const VOICE_MAX_RECORDING_SECONDS = 600;
// 16 kHz, 16-bit mono PCM is 32 000 bytes per second: ten minutes exactly.
export const VOICE_PCM_MAX_BYTES =
  VOICE_MAX_RECORDING_SECONDS * VOICE_PCM_SAMPLE_RATE * VOICE_PCM_BYTES_PER_SAMPLE * VOICE_PCM_CHANNELS;
// The Watch's Opus encoder measures about 2.5-3 KiB per second (roughly
// 20-24 kbit/s). Ten minutes at twice that rate, to leave room for a busier
// signal, is 4 MiB - a thousandth of the old bound.
export const VOICE_OPUS_MAX_BYTES = 4 * 1024 * 1024;
// Opening the recorder, bringing the selected desktop target forward and a BLE
// reconnect can all happen before the first encoded packet reaches the Bridge.
// Keep this separate from the streaming idle budget: a slow first packet is
// recoverable, while a five-second gap after audio is already flowing is a real
// transport stall.
export const VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS = 15_000;
// The Watch permits one BLE request/response exchange to take 10 seconds and
// keeps retrying a stalled upload for 30 seconds without progress
// (kVoiceNoProgressTimeoutMs) before it gives up. The Bridge must outlast that
// whole recovery window: at 15 s, one BLE stall mid-recording (a chunk exchange
// that timed out) expired the session while the Watch was still legitimately
// resuming it, and the recording was lost.
export const VOICE_PCM_IDLE_TIMEOUT_MS = 45_000;
/**
 * Deliberately nested, not equal, budgets:
 *
 *   Bailian ASR <= 30 s, refiner gets the remainder  -> sink finish <= 45 s
 *   receiver review watchdog                          -> 60 s
 *   firmware processing watchdog                      -> 75 s
 *
 * These were previously all 75 s, so the composed worst case met both
 * watchdogs at the same instant. When the device timer won that race it sent a
 * cancel, the Bridge recorded a successful cancellation, and the failure left
 * no desktop evidence at all.
 */
export const VOICE_REVIEW_TIMEOUT_MS = 60_000;

export interface VoiceRouteTarget {
  readonly hostId: string;
  /** `window` addresses the focused desktop window rather than a provider session. */
  readonly provider: "codex" | "claude" | "dsh" | "window";
  /** For `window` targets this carries the target window's bundle id. */
  readonly sessionId: string;
  /**
   * The conversation the Watch has selected, sent only with `voice.start`. A
   * window target's `sessionId` is a bundle id and can never name one, so
   * without this the desktop could do no better than guess at the provider's
   * most recent session.
   */
  readonly conversationId?: string;
  readonly leaseEpoch: number;
}

export interface VoicePcmStart {
  readonly type: "voice.start";
  readonly voiceSessionId: string;
  readonly target?: VoiceRouteTarget;
  /**
   * `opus` carries raw Opus packets that the Bridge wraps in Ogg; PCM at 8 KiB
   * per 0.25s measured 7x slower than real time on the device, which capped a
   * recording at about 10 seconds.
   */
  readonly format: "pcm_s16le" | "opus";
  readonly sampleRate: typeof VOICE_PCM_SAMPLE_RATE;
  readonly channels: typeof VOICE_PCM_CHANNELS;
  /** Opus only: frame duration and encoder pre-skip, needed to build the container. */
  readonly frameDurationMs?: number;
  readonly preSkip?: number;
}

export interface VoicePcmChunk {
  readonly type: "voice.chunk";
  readonly voiceSessionId: string;
  readonly sequence: number;
  readonly bytes: Uint8Array;
}

export interface VoicePcmFinish {
  readonly type: "voice.finish";
  readonly voiceSessionId: string;
  readonly totalChunks: number;
  readonly totalBytes: number;
  readonly audioSha256: string;
}

export interface VoicePcmCancel {
  readonly type: "voice.cancel";
  readonly voiceSessionId: string;
  readonly reason: "user" | "disconnect" | "timeout" | "capture_error";
}

export interface VoicePcmStatus {
  readonly type: "voice.status";
  readonly voiceSessionId: string;
}

export interface VoicePcmAck {
  readonly status: "recording" | "processing" | "completed" | "cancelled" | "submitted";
  readonly nextSequence: number;
  readonly acceptedBytes: number;
  readonly creditBytes: typeof VOICE_PCM_WINDOW_BYTES;
  readonly review?: VoiceReviewResult;
  /**
   * Recognised so far, while still recording. Never the final text: it carries
   * no refinement and the last sentence is still missing, so it is only ever
   * shown as progress and never delivered anywhere.
   */
  readonly partialText?: string;
}

export interface VoiceReviewResult {
  readonly rawText: string;
  readonly refinedText: string;
  readonly dictionaryMatches: readonly string[];
}

export interface VoicePcmSink {
  /**
   * Sentences the service has already settled, for a Watch that is still
   * recording. Optional: a sink that cannot report progress simply shows none.
   */
  readonly partialTranscript?: string;
  start(start: VoicePcmStart): void | Promise<void>;
  write(bytes: Uint8Array): void | Promise<void>;
  finish(summary: { readonly totalBytes: number; readonly audioSha256: string }):
    VoiceReviewResult | void | Promise<VoiceReviewResult | void>;
  abort(reason: string): void | Promise<void>;
}

const VOICE_PARTIAL_TEXT_MAX_BYTES = 240;

/**
 * Keeps the newest complete UTF-8 code points that fit the Watch envelope.
 * Recognition progress is presentation-only, so control characters are folded
 * to spaces and a truncated prefix is marked without ever splitting a glyph.
 */
function boundedVoicePartialText(value: string | undefined): string | undefined {
  const normalized = value?.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  if (Buffer.byteLength(normalized, "utf8") <= VOICE_PARTIAL_TEXT_MAX_BYTES) return normalized;
  const characters = Array.from(normalized);
  const ellipsis = "…";
  let bytes = Buffer.byteLength(ellipsis, "utf8");
  let start = characters.length;
  while (start > 0) {
    const next = Buffer.byteLength(characters[start - 1], "utf8");
    if (bytes + next > VOICE_PARTIAL_TEXT_MAX_BYTES) break;
    bytes += next;
    start -= 1;
  }
  return ellipsis + characters.slice(start).join("");
}

type ReceiverState = "idle" | "recording" | "processing" | "completed" | "cancelled" | "failed";

function validId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function validTarget(value: unknown): value is VoiceRouteTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Partial<VoiceRouteTarget>;
  return typeof target.hostId === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(target.hostId) &&
    // `window` is as valid here as it is at submit. It was omitted because
    // voice.start carried no target at all, so the only targets this ever saw
    // were session ones - and the moment the device names its destination when
    // recording begins, refusing the shape it actually sends would reject the
    // start outright.
    (target.provider === "codex" || target.provider === "claude" || target.provider === "dsh" ||
      target.provider === "window") &&
    typeof target.sessionId === "string" &&
    target.sessionId.length >= 1 && target.sessionId.length <= 128 && !/[\x00\r\n]/u.test(target.sessionId) &&
    (target.conversationId === undefined ||
      (typeof target.conversationId === "string" && target.conversationId.length >= 1 &&
       target.conversationId.length <= 128 && !/[\x00\r\n]/u.test(target.conversationId))) &&
    Number.isSafeInteger(target.leaseEpoch) && Number(target.leaseEpoch) > 0 && Number(target.leaseEpoch) <= 0xffff_ffff;
}

export function validVoicePcmStart(message: VoicePcmStart): boolean {
  if (message.type !== "voice.start" || !validId(message.voiceSessionId) ||
      (message.target !== undefined && !validTarget(message.target)) ||
      (message.format !== "pcm_s16le" && message.format !== "opus") ||
      message.sampleRate !== VOICE_PCM_SAMPLE_RATE || message.channels !== VOICE_PCM_CHANNELS) {
    return false;
  }
  return message.format !== "opus" ||
    (Number.isFinite(message.frameDurationMs) && (message.frameDurationMs ?? 0) > 0 &&
     Number.isSafeInteger(message.preSkip) && (message.preSkip ?? -1) >= 0 &&
     (message.preSkip ?? 0) <= 0xffff);
}

/**
 * `sink.finish()` runs detached from the request that started it, so its
 * outcome has to be announced when it lands. Reporting it only through
 * `status()` meant that a device which gave up first discarded the real failure
 * and left no evidence anywhere.
 */
export interface VoiceProcessingSettled {
  readonly voiceSessionId: string;
  readonly durationMs: number;
  readonly outcome: "completed" | "failed";
  readonly error?: Error;
  readonly observed: boolean;
}

/** Measured cost of the upload phase; carries no audio, target or identity. */
export interface VoiceUploadMeasured {
  readonly chunks: number;
  readonly bytes: number;
  readonly durationMs: number;
  readonly msPerChunk: number;
}

export class VoicePcmSessionReceiver {
  readonly #sink: VoicePcmSink;
  readonly #now: () => number;
  readonly #onProcessingSettled: (event: VoiceProcessingSettled) => void;
  #state: ReceiverState = "idle";
  #sessionId = "";
  #startedAt = 0;
  #lastAudioProgressAt = 0;
  #nextSequence = 0;
  #acceptedBytes = 0;
  #hash = createHash("sha256");
  #lastChunk: { sequence: number; sha256: string } | null = null;
  #completed: VoicePcmAck | null = null;
  #completedSha256 = "";
  #review: VoiceReviewResult | undefined;
  #processingResult: { readonly review?: VoiceReviewResult; readonly error?: Error } | null = null;
  #processingStartedAt = 0;
  /** Serialises the detached cloud uplink so audio still arrives in order. */
  #uplink: Promise<void> = Promise.resolve();
  #uplinkError: unknown = null;
  /** Opus packets have no sample alignment and are ~8x denser than PCM. */
  #opus = false;
  readonly #onUploadMeasured: (event: VoiceUploadMeasured) => void;
  readonly #spool: VoiceSpoolSession | undefined;

  constructor(sink: VoicePcmSink, now: () => number = Date.now,
              onProcessingSettled: (event: VoiceProcessingSettled) => void = () => {},
              onUploadMeasured: (event: VoiceUploadMeasured) => void = () => {},
              spool?: VoiceSpoolSession) {
    this.#sink = sink;
    this.#now = now;
    this.#onProcessingSettled = onProcessingSettled;
    this.#onUploadMeasured = onUploadMeasured;
    this.#spool = spool;
  }

  get state(): ReceiverState { return this.#state; }
  get nextSequence(): number { return this.#nextSequence; }
  get acceptedBytes(): number { return this.#acceptedBytes; }
  get review(): VoiceReviewResult | undefined {
    return this.#state === "completed" ? this.#review : undefined;
  }

  resume(sessionId: string): VoicePcmAck {
    this.#requireRecording(sessionId);
    // Lost-ACK recovery returns durable progress; it is not new audio and must
    // not renew either the first-chunk deadline or the streaming idle budget.
    return this.#ack("recording");
  }

  async start(message: VoicePcmStart): Promise<VoicePcmAck> {
    if (this.#state !== "idle" || !validVoicePcmStart(message)) {
      return this.#fail("invalid voice start", false, "invalid_request");
    }
    this.#opus = message.format === "opus";
    const now = this.#now();
    this.#state = "recording";
    this.#sessionId = message.voiceSessionId;
    this.#startedAt = now;
    try {
      await this.#sink.start(message);
    } catch (error) {
      await this.#fail("voice sink start failed", true, "asr_transport", error);
    }
    try {
      await this.#spool?.replay(async (bytes, sequence) => {
        if (sequence !== this.#nextSequence || bytes.byteLength < 2 ||
            bytes.byteLength > VOICE_PCM_MAX_CHUNK_BYTES ||
            (!this.#opus && bytes.byteLength % VOICE_PCM_BYTES_PER_SAMPLE !== 0) ||
            this.#acceptedBytes + bytes.byteLength > this.#maxBytes()) {
          throw new Error("Voice spool contains invalid chunk progress");
        }
        await this.#sink.write(bytes);
        const chunkSha = createHash("sha256").update(bytes).digest("hex");
        this.#hash.update(bytes);
        this.#acceptedBytes += bytes.byteLength;
        this.#lastChunk = { sequence, sha256: chunkSha };
        this.#nextSequence += 1;
        this.#lastAudioProgressAt = this.#now();
      });
      if (this.#spool && (this.#spool.nextSequence !== this.#nextSequence ||
          this.#spool.acceptedBytes !== this.#acceptedBytes)) {
        throw new Error("Voice spool recovery progress mismatch");
      }
    } catch (error) {
      await this.#fail("voice spool recovery failed", true, "asr_transport", error);
    }
    return this.#ack("recording");
  }

  async chunk(message: VoicePcmChunk): Promise<VoicePcmAck> {
    this.#requireRecording(message.voiceSessionId);
    await this.#expireIfNeeded();
    if (message.type !== "voice.chunk" || !Number.isSafeInteger(message.sequence) || message.sequence < 0 ||
        message.sequence >= VOICE_PCM_MAX_CHUNKS || !(message.bytes instanceof Uint8Array) ||
        message.bytes.byteLength < 2 || message.bytes.byteLength > VOICE_PCM_MAX_CHUNK_BYTES ||
        (!this.#opus && message.bytes.byteLength % VOICE_PCM_BYTES_PER_SAMPLE !== 0)) {
      return this.#fail("invalid voice chunk", true, "invalid_request");
    }
    const chunkSha = createHash("sha256").update(message.bytes).digest("hex");
    if (message.sequence === this.#nextSequence - 1 && this.#lastChunk?.sequence === message.sequence &&
        this.#lastChunk.sha256 === chunkSha) {
      return this.#ack("recording");
    }
    if (message.sequence !== this.#nextSequence) {
      return this.#fail("voice chunk sequence or duration violation", true, "invalid_request");
    }
    if (this.#acceptedBytes + message.bytes.byteLength > this.#maxBytes()) {
      // Over the recording limit. Nothing retained for this session can be
      // completed any more, so its audio is deleted now rather than kept.
      return this.#fail("voice chunk sequence or duration violation", true, "invalid_request",
        undefined, `limit=${this.#maxBytes()}B`, true);
    }
    // The cloud ASR consumes audio at roughly real time. Awaiting its socket
    // here made the Watch inherit that pacing - measured at 769ms per 8 KiB
    // chunk, three times slower than the recording itself - so a long recording
    // could never be uploaded inside the session budget. The uplink is chained
    // to preserve order and its failure is surfaced on a later call, but the
    // device is no longer held behind it.
    if (this.#uplinkError) {
      await this.#fail("voice sink write failed", true, "asr_transport", this.#uplinkError);
    }
    const bytes = message.bytes.slice();
    try {
      await this.#spool?.appendChunk(message.sequence, bytes);
    } catch (error) {
      await this.#fail("voice spool write failed", true, "internal", error);
    }
    this.#uplink = this.#uplink.then(() => this.#sink.write(bytes)).catch((error: unknown) => {
      this.#uplinkError ??= error instanceof Error ? error : new Error("voice sink write failed");
    });
    this.#hash.update(message.bytes);
    this.#acceptedBytes += message.bytes.byteLength;
    this.#lastChunk = { sequence: message.sequence, sha256: chunkSha };
    this.#nextSequence += 1;
    this.#lastAudioProgressAt = this.#now();
    return this.#ack("recording");
  }

  async finish(message: VoicePcmFinish): Promise<VoicePcmAck> {
    if (this.#state === "processing" && message.type === "voice.finish" &&
        message.voiceSessionId === this.#sessionId && this.#completed &&
        message.totalChunks === this.#completed.nextSequence &&
        message.totalBytes === this.#completed.acceptedBytes &&
        message.audioSha256 === this.#completedSha256) {
      return this.#ack("processing");
    }
    if (this.#state === "completed" && message.type === "voice.finish" && message.voiceSessionId === this.#sessionId &&
        this.#completed &&
        message.totalChunks === this.#completed.nextSequence && message.totalBytes === this.#completed.acceptedBytes &&
        message.audioSha256 === this.#completedSha256) {
      return this.#completed;
    }
    this.#requireRecording(message.voiceSessionId);
    await this.#expireIfNeeded();
    // Chunks were acknowledged before reaching the cloud, so the tail of the
    // uplink has to be drained here - and any failure it accumulated reported -
    // before the audio can be declared complete.
    await this.#uplink;
    if (this.#uplinkError) {
      await this.#fail("voice sink write failed", true, "asr_transport", this.#uplinkError);
    }
    const minimumBytes = this.#opus ? VOICE_OPUS_MIN_BYTES : VOICE_PCM_MIN_BYTES;
    if (message.type !== "voice.finish" || !Number.isSafeInteger(message.totalChunks) ||
        !Number.isSafeInteger(message.totalBytes) || message.totalChunks !== this.#nextSequence ||
        message.totalBytes !== this.#acceptedBytes || this.#acceptedBytes < minimumBytes ||
        typeof message.audioSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(message.audioSha256)) {
      return this.#fail("invalid voice finish", true, "invalid_request");
    }
    const audioSha256 = this.#hash.digest("hex");
    if (audioSha256 !== message.audioSha256) {
      // The retained bytes are not the recording the Watch made: resuming from
      // them could only repeat the mismatch, so they are deleted.
      return this.#fail("voice audio hash mismatch", true, "audio_hash_mismatch", undefined, "", true);
    }
    this.#state = "processing";
    this.#processingStartedAt = this.#now();
    // Chunks are deliberately not logged, so upload cost was invisible and a
    // 3-second clip looked identical to one that nearly exhausted the budget.
    // ms-per-chunk is what decides whether a 60s recording's ~235 round trips
    // complete only after the wearer explicitly finishes the rolling stream.
    this.#reportUploadCost(this.#processingStartedAt - this.#startedAt);
    this.#completedSha256 = audioSha256;
    this.#completed = this.#ack("processing");
    void Promise.resolve(this.#sink.finish({ totalBytes: this.#acceptedBytes, audioSha256 }))
      .then(async (review) => {
        if (this.#state !== "processing") return;
        await this.#spool?.remove();
        if (this.#state !== "processing") return;
        this.#processingResult = { review: review ?? undefined };
        this.#announceSettled("completed");
      })
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error("voice sink finish failed");
        this.#processingResult = { error: failure };
        this.#announceSettled("failed", failure);
      });
    return this.#completed;
  }

  async status(message: VoicePcmStatus): Promise<VoicePcmAck> {
    if (message.type !== "voice.status" || message.voiceSessionId !== this.#sessionId) {
      throw new Error("No matching voice session");
    }
    if (this.#state === "processing") {
      if (this.#now() - this.#processingStartedAt > VOICE_REVIEW_TIMEOUT_MS) {
        await this.#fail("voice review timeout", true, "asr_timeout");
      }
      if (!this.#processingResult) return this.#ack("processing");
      if (this.#processingResult.error) {
        await this.#fail("voice sink finish failed", true, "internal", this.#processingResult.error);
      }
      // The Watch reviews exactly the text that will be delivered, so the
      // single-line, control-free form is fixed here rather than at Send.
      const review = this.#processingResult.review;
      this.#review = review ? { ...review, refinedText: sanitizeDictationText(review.refinedText) } : review;
      this.#state = "completed";
      this.#completed = this.#ack("completed");
    }
    if (this.#state === "completed" && this.#completed) return this.#completed;
    if (this.#state === "cancelled") return this.#ack("cancelled");
    throw new Error("Voice review is not available");
  }

  async cancel(message: VoicePcmCancel): Promise<VoicePcmAck> {
    if ((this.#state !== "recording" && this.#state !== "processing") ||
        message.voiceSessionId !== this.#sessionId) {
      throw new Error("No matching active voice session");
    }
    if (message.type !== "voice.cancel" || !["user", "disconnect", "timeout", "capture_error"].includes(message.reason)) {
      return this.#fail("invalid voice cancel", true, "invalid_request");
    }
    try {
      await this.#sink.abort(message.reason);
    } catch {
      this.#state = "failed";
      await this.#spool?.close().catch(() => undefined);
      throw new Error("voice sink cancel failed");
    }
    try {
      // `user` is the actual cancelled outcome. Disconnect, timeout and capture
      // faults are recovery paths even though the wire message is voice.cancel.
      if (message.reason === "user") await this.#spool?.remove();
      else await this.#spool?.close();
    } catch (error) {
      this.#state = "failed";
      throw new VoiceFailure("internal", "voice spool cleanup failed",
        error instanceof Error ? error.message : "");
    }
    this.#state = "cancelled";
    return this.#ack("cancelled");
  }

  async close(): Promise<void> {
    if (this.#state === "recording" || this.#state === "processing") {
      try { await this.#sink.abort("bridge shutdown"); } catch { /* Preserve the spool regardless. */ }
      this.#state = "failed";
    }
    await this.#spool?.close().catch(() => undefined);
  }

  async expire(): Promise<void> {
    if (this.#state !== "recording") return;
    await this.#expireIfNeeded();
  }

  #maxBytes(): number {
    return this.#opus ? VOICE_OPUS_MAX_BYTES : VOICE_PCM_MAX_BYTES;
  }

  #requireRecording(sessionId: string): void {
    if (this.#state !== "recording" || sessionId !== this.#sessionId) {
      throw new Error("No matching active voice session");
    }
  }

  #reportUploadCost(durationMs: number): void {
    try {
      this.#onUploadMeasured({
        chunks: this.#nextSequence,
        bytes: this.#acceptedBytes,
        durationMs,
        msPerChunk: this.#nextSequence > 0 ? Math.round(durationMs / this.#nextSequence) : 0,
      });
    } catch { /* diagnostics must never change the session outcome */ }
  }

  async #expireIfNeeded(): Promise<void> {
    const now = this.#now();
    const awaitingFirstChunk = this.#nextSequence === 0;
    const idle = now - (awaitingFirstChunk ? this.#startedAt : this.#lastAudioProgressAt);
    const idleLimit = awaitingFirstChunk ? VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS : VOICE_PCM_IDLE_TIMEOUT_MS;
    // A stalled uplink and an upload that simply ran long produce the same
    // `session_timeout` on the Watch, so the measurement has to say which.
    // Progress is included because a stall at the first chunk and a stall at
    // the four-hundredth are different failures.
    const progress = `chunks=${this.#nextSequence} bytes=${this.#acceptedBytes}`;
    if (idle > idleLimit) {
      // Reporting upload cost only on a successful finish meant a timing
      // failure - the case actually being diagnosed - produced no measurement.
      this.#reportUploadCost(now - this.#startedAt);
    }
    if (idle > idleLimit) {
      await this.#fail("voice session timeout", true, "session_timeout", undefined,
        `phase=${awaitingFirstChunk ? "awaiting_first_chunk" : "streaming"} ` +
        `idle=${idle}ms limit=${idleLimit}ms ${progress}`);
    }
  }

  #announceSettled(outcome: "completed" | "failed", error?: Error): void {
    try {
      this.#onProcessingSettled({
        voiceSessionId: this.#sessionId,
        durationMs: this.#now() - this.#processingStartedAt,
        outcome,
        ...(error ? { error } : {}),
        // `false` means the device had already stopped waiting, so this outcome
        // would otherwise have been discarded without a trace.
        observed: this.#state === "processing",
      });
    } catch { /* diagnostics must never change the session outcome */ }
  }

  #ack(status: VoicePcmAck["status"]): VoicePcmAck {
    // Recognition already happens while the Watch is recording. Return a
    // bounded display-only tail on recording/processing acknowledgements so the
    // wearer sees speech settle in-stream instead of waiting on an empty
    // ANALYZING screen. This field is never accepted by submit(); only the final
    // review produced after task-finished can be delivered to a desktop app.
    let partialText: string | undefined;
    if (status === "recording" || status === "processing") {
      try { partialText = boundedVoicePartialText(this.#sink.partialTranscript); }
      catch { /* Progress rendering must never fail an otherwise valid voice session. */ }
    }
    return { status, nextSequence: this.#nextSequence, acceptedBytes: this.#acceptedBytes,
      creditBytes: VOICE_PCM_WINDOW_BYTES, ...(partialText ? { partialText } : {}),
      ...(this.#review ? { review: this.#review } : {}) };
  }

  /**
   * Every terminal path carries a code. When the sink already produced a typed
   * failure its code and measurements win, because the sink knows why far more
   * precisely than the receiver does.
   */
  async #fail(reason: string, abortSink = true,
              code: VoiceErrorCode = "invalid_request", cause?: unknown, detail = "",
              discardAudio = false): Promise<never> {
    if (abortSink && this.#state !== "failed") {
      try { await this.#sink.abort(reason); } catch { /* retain the original failure */ }
    }
    this.#state = "failed";
    // A failure the Watch can recover from by resuming keeps its audio, and the
    // spool's age limit removes it if nobody comes back. One that can never be
    // resumed gives the audio up immediately.
    if (discardAudio) await this.#spool?.remove().catch(() => undefined);
    else await this.#spool?.close().catch(() => undefined);
    if (cause instanceof VoiceFailure) throw new VoiceFailure(cause.code, reason, cause.detail);
    // Transport faults arrive as plain Errors - "Bailian WebSocket closed
    // (1000: ...)" - and dropping the message left the desktop log with nothing
    // but the generic reason, which is what made this class of failure
    // undiagnosable without attaching a debugger.
    throw new VoiceFailure(code, reason, detail || (cause instanceof Error ? cause.message : ""));
  }
}
