import { randomInt, randomUUID } from "node:crypto";

import type { VoicePcmSink, VoicePcmStart, VoiceReviewResult } from "../voice/pcm-session.ts";
import type { BailianAsrConfig } from "./bailian-config.ts";
import { buildBailianFinishTask, buildBailianRunTask, parseBailianServerEvent } from "./bailian-protocol.ts";
import { createLocalShortDraft, createVoiceReviewBundle, normalizeTranscript, VoiceStageTimer, type DictionaryRule,
  type RefinedVoiceDraft, type VoiceStageTimingOptions } from "./voice-review.ts";
import { VoiceFailure, classifyBailianFailure } from "../voice/voice-failure.ts";
import { OggOpusStream } from "./ogg-opus-stream.ts";
import { OpusPacketFramer } from "./opus-packet-framing.ts";

export interface BailianRealtimeSocket {
  sendText(value: string): void | Promise<void>;
  sendBinary(value: Uint8Array): void | Promise<void>;
  receive(timeoutMs?: number): unknown | Promise<unknown>;
  close(): void | Promise<void>;
  /**
   * Events already arrived and unread, when the transport can say. A socket that
   * does not report it simply never streams partials: the drain is a read-ahead,
   * never a wait, so an unknown queue depth has to mean "nothing to take".
   */
  readonly pending?: number;
}

export interface BailianRealtimeSocketFactory {
  connect(options: { readonly url: URL; readonly headers: Readonly<Record<string, string>> }):
    BailianRealtimeSocket | Promise<BailianRealtimeSocket>;
}

export interface VoiceDraftRefiner {
  refine(input: { readonly rawTranscript: string; readonly normalizedTranscript: string;
                  readonly protectedTokens: readonly string[]; readonly target?: VoicePcmStart["target"] }):
    RefinedVoiceDraft | Promise<RefinedVoiceDraft>;
}

export interface BailianRealtimeVoiceSinkOptions extends VoiceStageTimingOptions {
  readonly config: BailianAsrConfig;
  readonly apiKey: string;
  readonly socketFactory: BailianRealtimeSocketFactory;
  readonly refiner: VoiceDraftRefiner;
  readonly dictionary?: readonly DictionaryRule[];
  readonly vocabularyId?: string;
  readonly languageHint?: string;
  readonly createTaskId?: () => string;
  /** Absolute budget for finish-task plus refinement. Must stay below the receiver watchdog. */
  readonly finishBudgetMs?: number;
  /** Share of the budget the transcription phase may consume before refinement. */
  readonly transcriptionBudgetMs?: number;
  readonly minimumRefineBudgetMs?: number;
  /** Short normalized prompts at or below this size bypass remote refinement. */
  readonly localRefineMaxChars?: number;
  readonly onStage?: (stage: "asr" | "refine", durationMs: number, outcome: "ok" | "failed") => void;
}

export class BailianRealtimeVoiceSink implements VoicePcmSink {
  readonly #options: BailianRealtimeVoiceSinkOptions;
  readonly #timing: VoiceStageTimer;
  #socket: BailianRealtimeSocket | null = null;
  #taskId = "";
  #start: VoicePcmStart | null = null;
  #closed = false;
  /** Set only for Opus sessions: the device sends packets, the service wants Ogg. */
  #ogg: OggOpusStream | null = null;
  #framer: OpusPacketFramer | null = null;
  #oggStarted = false;
  #frameDurationMs = 20;
  readonly #sentences = new Map<number, string>();
  /** Latest unsettled sentence. It is display-only and never enters final delivery. */
  #liveSentence: { readonly sentenceId: number; readonly text: string } | null = null;
  #transcriptBytes = 0;
  /**
   * A failure seen while draining partials mid-recording. It cannot be thrown
   * from there - the caller is uploading a chunk, and the session's failure path
   * belongs to finish - so it is held and raised at the next opportunity rather
   * than dropped, which would turn a refused task into a silent timeout.
   */
  #drainFailure: VoiceFailure | null = null;
  #audioBytes = 0;
  #audioSamples = 0;
  #audioPeak = 0;
  #audioSumSquares = 0;
  static readonly maximumFinishEvents = 512;
  static readonly maximumTranscriptBytes = 64 * 1024;
  /**
   * Below this peak amplitude a 16-bit capture carries no recoverable speech.
   * It exists to tell "the Watch uploaded silence" apart from "the cloud heard
   * nothing in real audio" — otherwise both surface as an empty transcript.
   */
  static readonly silencePeakThreshold = 300;
  static readonly silenceRmsThreshold = 80;
  static readonly defaultFinishBudgetMs = 45_000;
  static readonly defaultTranscriptionBudgetMs = 30_000;
  /** Refinement always keeps at least this much, otherwise the phase is pointless. */
  static readonly minimumRefineBudgetMs = 8_000;

  constructor(options: BailianRealtimeVoiceSinkOptions) {
    if (!options.apiKey.trim()) throw new Error("Bailian API key is required");
    this.#options = options;
    this.#timing = new VoiceStageTimer(options);
  }

  async start(start: VoicePcmStart): Promise<void> {
    if (this.#socket || this.#closed) throw new Error("Bailian voice sink cannot be reused");
    // Start-to-last-audio-flush includes connection setup and streaming capture;
    // it is not a pure network transfer benchmark or a device-side timestamp.
    this.#timing.begin("uplink_complete");
    this.#taskId = (this.#options.createTaskId ?? randomUUID)();
    this.#start = start;
    try {
      this.#socket = await this.#options.socketFactory.connect({
        url: this.#options.config.endpoint,
        headers: {
          Authorization: `Bearer ${this.#options.apiKey}`,
          "User-Agent": "VibeCoding-Bridge/0.1",
          "X-DashScope-WorkSpace": this.#options.config.workspaceId,
        },
      });
    } catch (error) {
      this.#timing.end("failed");
      // A handshake rejection is where a wrong key or workspace surfaces, and it
      // is indistinguishable from a network fault at this layer.
      throw new VoiceFailure("asr_transport", "Bailian WebSocket handshake failed",
        error instanceof Error ? error.message : "");
    }
    try {
      // The device streams raw Opus packets; Bailian requires them inside an
      // Ogg container, which the Watch has neither the flash nor the cycles for.
      if (start.format === "opus") {
        this.#framer = new OpusPacketFramer();
        this.#ogg = new OggOpusStream({
          serialNumber: randomInt(1, 0xffff_ffff),
          sampleRate: start.sampleRate,
          channels: start.channels,
          preSkip: start.preSkip,
          // ~500ms per page: low enough for streaming ASR, and container
          // overhead drops from 36% at one packet per page to about 3%.
          packetsPerPage: 25,
        });
        this.#frameDurationMs = start.frameDurationMs ?? 20;
      }
      await this.#socket.sendText(JSON.stringify(buildBailianRunTask(this.#options.config, {
        taskId: this.#taskId, vocabularyId: this.#options.vocabularyId,
        languageHint: this.#options.languageHint,
        audioFormat: start.format === "opus" ? "opus" : "pcm",
      })));
      const event = parseBailianServerEvent(await this.#socket.receive(15_000));
      this.#assertTask(event.taskId);
      if (event.type === "failed") {
        throw new VoiceFailure(classifyBailianFailure(event.code, event.message),
          `Bailian task failed: ${event.code}`, event.message);
      }
      if (event.type !== "started") {
        throw new VoiceFailure("asr_task_failed", "Bailian did not acknowledge run-task", event.type);
      }
    } catch (error) {
      this.#timing.end("failed");
      await this.#close();
      throw error instanceof VoiceFailure ? error
        : new VoiceFailure("asr_transport", "Bailian run-task failed",
            error instanceof Error ? error.message : "");
    }
  }

  /**
   * Recognition visible so far, in order. Finalised sentences are followed by
   * the service's latest unsettled sentence so the Watch can show in-stream
   * feedback. The unsettled sentence is display-only: finish() still builds the
   * deliverable transcript exclusively from #sentences after task-finished.
   */
  get partialTranscript(): string {
    const visible = new Map(this.#sentences);
    if (this.#liveSentence && !visible.has(this.#liveSentence.sentenceId)) {
      visible.set(this.#liveSentence.sentenceId, this.#liveSentence.text);
    }
    return [...visible.entries()].sort(([left], [right]) => left - right)
      .map(([, text]) => text).join("").trim();
  }

  #recordPartial(sentenceId: number, text: string): void {
    if (this.#sentences.has(sentenceId)) return;
    this.#liveSentence = { sentenceId, text };
  }

  #recordSentence(sentenceId: number, text: string): void {
    const previous = this.#sentences.get(sentenceId);
    this.#transcriptBytes -= previous ? Buffer.byteLength(previous, "utf8") : 0;
    this.#transcriptBytes += Buffer.byteLength(text, "utf8");
    if ((this.#sentences.size >= 256 && previous === undefined) ||
        this.#transcriptBytes > BailianRealtimeVoiceSink.maximumTranscriptBytes) {
      throw new VoiceFailure("asr_transcript_limit", "Bailian transcript exceeded its limit");
    }
    this.#sentences.set(sentenceId, text);
    if (this.#liveSentence?.sentenceId === sentenceId) this.#liveSentence = null;
  }

  /**
   * Takes the events that have already arrived, without ever waiting for one.
   *
   * The service settles sentences while the wearer is still speaking, and those
   * events used to sit in the socket queue until finish-task. Reading them here
   * is what lets the Watch show words as they are recognised; it changes nothing
   * about the transcript, which is still assembled from the same sentences.
   */
  async #drainSettledSentences(): Promise<void> {
    const socket = this.#socket;
    if (!socket || this.#drainFailure) return;
    let taken = 0;
    while ((socket.pending ?? 0) > 0 && taken++ < BailianRealtimeVoiceSink.maximumFinishEvents) {
      let event;
      try {
        event = parseBailianServerEvent(await socket.receive(5_000));
      } catch (error) {
        this.#drainFailure = error instanceof VoiceFailure ? error
          : new VoiceFailure("asr_transport", "Bailian partial drain failed",
              error instanceof Error ? error.message : "");
        return;
      }
      try {
        this.#assertTask(event.taskId);
        if (event.type === "failed") {
          this.#drainFailure = new VoiceFailure(classifyBailianFailure(event.code, event.message),
            `Bailian task failed: ${event.code}`, event.message);
          return;
        }
        if (event.type === "partial") this.#recordPartial(event.sentenceId, event.text);
        if (event.type === "final") this.#recordSentence(event.sentenceId, event.text);
      } catch (error) {
        this.#drainFailure = error instanceof VoiceFailure ? error
          : new VoiceFailure("asr_task_failed", "Bailian partial drain rejected an event",
              error instanceof Error ? error.message : "");
        return;
      }
    }
  }

  async write(bytes: Uint8Array): Promise<void> {
    try {
      await this.#write(bytes);
    } catch (error) {
      this.#timing.end("failed");
      throw error;
    }
  }

  async #write(bytes: Uint8Array): Promise<void> {
    if (!this.#socket || this.#closed || bytes.byteLength === 0) {
      throw new VoiceFailure("asr_transport", "Bailian voice sink is not active");
    }
    if (this.#ogg && this.#framer) {
      let packets: Uint8Array[];
      try {
        packets = this.#framer.push(bytes);
      } catch (error) {
        throw new VoiceFailure("asr_transport", "Malformed Opus packet stream",
          error instanceof Error ? error.message : "");
      }
      if (!this.#oggStarted) {
        this.#oggStarted = true;
        await this.#socket.sendBinary(this.#ogg.headers());
      }
      for (const packet of packets) {
        const page = this.#ogg.push(packet, this.#frameDurationMs);
        if (page.byteLength > 0) await this.#socket.sendBinary(page);
      }
    } else {
      // Peak/RMS is a PCM-domain measurement used to tell a silent microphone
      // from speech the service could not transcribe; Opus is already encoded.
      this.#measure(bytes);
      await this.#socket.sendBinary(bytes);
    }
    // Read-ahead only: never waits, so an upload is not paced by the service.
    // It has to run for both formats. The device sends nothing but Opus, and
    // returning early from that branch left every event the service emits while
    // the wearer speaks queued in the transport: a long recording overran the
    // queue, the socket was torn down, and the next chunk failed to write.
    await this.#drainSettledSentences();
    if (this.#drainFailure) throw this.#drainFailure;
  }

  /** Accumulates peak and RMS over the little-endian 16-bit stream. */
  #measure(bytes: Uint8Array): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = bytes.byteLength >> 1;
    for (let index = 0; index < samples; index += 1) {
      const sample = view.getInt16(index * 2, true);
      const magnitude = sample < 0 ? -sample : sample;
      if (magnitude > this.#audioPeak) this.#audioPeak = magnitude;
      this.#audioSumSquares += sample * sample;
    }
    this.#audioSamples += samples;
    this.#audioBytes += bytes.byteLength;
  }

  get audioStatistics(): { readonly bytes: number; readonly peak: number;
                           readonly rms: number; readonly silent: boolean } {
    const rms = this.#audioSamples === 0
      ? 0 : Math.round(Math.sqrt(this.#audioSumSquares / this.#audioSamples));
    return {
      bytes: this.#audioBytes,
      peak: this.#audioPeak,
      rms,
      silent: this.#audioPeak < BailianRealtimeVoiceSink.silencePeakThreshold &&
        rms < BailianRealtimeVoiceSink.silenceRmsThreshold,
    };
  }

  async finish(): Promise<VoiceReviewResult> {
    if (!this.#socket || !this.#start || this.#closed) {
      throw new VoiceFailure("asr_transport", "Bailian voice sink is not active");
    }
    try {
      if (this.#ogg && this.#oggStarted) {
        // Flushes the packets held back so the last page can carry EOS.
        const tail = this.#ogg.finish();
        if (tail.byteLength > 0) await this.#socket.sendBinary(tail);
      }
      if (this.#drainFailure) throw this.#drainFailure;
      this.#timing.end("ok");
      // Includes sending finish-task and waiting for task-finished, not merely
      // the first settled sentence (which may arrive during streaming upload).
      this.#timing.begin("asr_final");
      await this.#socket.sendText(JSON.stringify(buildBailianFinishTask(this.#taskId)));
      const clock = this.#timing.now;
      const startedAt = clock();
      const totalBudget = this.#options.finishBudgetMs ?? BailianRealtimeVoiceSink.defaultFinishBudgetMs;
      const transcriptionBudget = Math.min(
        this.#options.transcriptionBudgetMs ?? BailianRealtimeVoiceSink.defaultTranscriptionBudgetMs,
        totalBudget - this.#minimumRefineBudget());
      const deadline = startedAt + transcriptionBudget;
      let eventCount = 0;
      while (eventCount++ < BailianRealtimeVoiceSink.maximumFinishEvents) {
        const remaining = deadline - clock();
        if (remaining <= 0) {
          throw new VoiceFailure("asr_timeout", "Bailian finish task exceeded its deadline",
            this.#statisticsDetail());
        }
        const event = parseBailianServerEvent(await this.#socket.receive(Math.min(remaining, 5_000)));
        this.#assertTask(event.taskId);
        if (event.type === "failed") {
          throw new VoiceFailure(classifyBailianFailure(event.code, event.message),
            `Bailian task failed: ${event.code}`, `${event.message} ${this.#statisticsDetail()}`);
        }
        if (event.type === "partial") this.#recordPartial(event.sentenceId, event.text);
        if (event.type === "final") this.#recordSentence(event.sentenceId, event.text);
        if (event.type !== "finished") continue;
        break;
      }
      if (eventCount > BailianRealtimeVoiceSink.maximumFinishEvents) {
        throw new VoiceFailure("asr_task_failed", "Bailian emitted too many finish events");
      }
      const rawText = [...this.#sentences.entries()].sort(([left], [right]) => left - right)
        .map(([, text]) => text).join("").trim();
      this.#legacyStage("asr", clock() - startedAt, "ok");
      if (!rawText) {
        // An empty transcript has two very different causes. Splitting them here
        // is what makes one reproduction conclusive instead of suggestive.
        // Peak/RMS is measured over PCM samples. An Opus session arrives already
        // encoded, so the Bridge cannot tell a silent microphone from speech it
        // failed to transcribe - and reporting "silent" on a zeroed counter
        // would be a fabricated diagnosis.
        const statistics = this.audioStatistics;
        const silent = !this.#ogg && statistics.silent;
        throw new VoiceFailure(silent ? "asr_silent_audio" : "asr_no_speech",
          "Bailian returned no final transcript", this.#statisticsDetail());
      }
      this.#timing.end("ok");
      const normalized = normalizeTranscript(rawText, this.#options.dictionary ?? []);
      const refineStartedAt = clock();
      this.#timing.begin("refine_complete");
      // Whatever the transcription phase did not spend belongs to refinement, so
      // the two phases can never add up past the receiver watchdog.
      const refineBudget = Math.max(this.#minimumRefineBudget(),
        startedAt + totalBudget - refineStartedAt);
      let refined: RefinedVoiceDraft;
      try {
        refined = createLocalShortDraft(normalized, this.#options.localRefineMaxChars ?? 0) ??
          await this.#withBudget(this.#options.refiner.refine({
            rawTranscript: normalized.rawTranscript,
            normalizedTranscript: normalized.normalizedTranscript,
            protectedTokens: normalized.protectedTokens,
            target: this.#start.target,
          }), refineBudget);
        this.#timing.end("ok");
        this.#legacyStage("refine", clock() - refineStartedAt, "ok");
      } catch (error) {
        this.#timing.end("failed");
        this.#legacyStage("refine", clock() - refineStartedAt, "failed");
        // The transcript succeeded; only the refinement step failed. Reporting
        // this as an ASR failure would send the next reproduction to the wrong
        // subsystem.
        throw new VoiceFailure("refiner_failed", "Bailian refiner failed",
          error instanceof Error ? error.message : "");
      }
      this.#timing.begin("review_ready");
      const review = createVoiceReviewBundle(normalized, refined);
      this.#timing.end("ok");
      return {
        rawText: review.rawTranscript,
        refinedText: review.prompt,
        dictionaryMatches: review.changes.map((change) => change.to),
      };
    } catch (error) {
      this.#timing.end("failed");
      throw error;
    } finally {
      await this.#close();
    }
  }

  async abort(): Promise<void> {
    this.#timing.end("cancelled");
    await this.#close();
  }

  #legacyStage(stage: "asr" | "refine", durationMs: number, outcome: "ok" | "failed"): void {
    try {
      Promise.resolve(this.#options.onStage?.(stage, durationMs, outcome)).catch(() => undefined);
    } catch { /* Preserve the legacy signature without making logging a failure path. */ }
  }

  #minimumRefineBudget(): number {
    return this.#options.minimumRefineBudgetMs ?? BailianRealtimeVoiceSink.minimumRefineBudgetMs;
  }

  async #withBudget<T>(work: T | PromiseLike<T>, budgetMs: number): Promise<T> {
    // A refiner may legitimately answer synchronously, so normalize before
    // racing rather than assuming a thenable.
    const pending = Promise.resolve(work);
    // The refiner owns its own abort signal, so a losing race still unwinds;
    // this only stops the loser from surfacing as an unhandled rejection.
    pending.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(budgetMs)}ms`)), budgetMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #statisticsDetail(): string {
    const statistics = this.audioStatistics;
    return `peak=${statistics.peak} rms=${statistics.rms} bytes=${statistics.bytes}`;
  }

  #assertTask(taskId: string): void {
    if (taskId !== this.#taskId) {
      throw new VoiceFailure("asr_task_failed", "Bailian event task_id mismatch");
    }
  }

  async #close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const socket = this.#socket;
    this.#socket = null;
    if (socket) await socket.close();
  }
}
