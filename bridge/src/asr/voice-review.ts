import { performance } from "node:perf_hooks";

/** Fixed, content-free milestones. No audio, transcripts, routes, IDs or errors. */
export interface VoiceStageTimingEvent {
  readonly stage: "uplink_complete" | "asr_final" | "refine_complete" | "review_ready";
  /** Time spent in this phase, including time until failure/cancellation. */
  readonly durationMs: number;
  /** Time since sink.start(), or refine() for a standalone chat refiner. */
  readonly elapsedMs: number;
  readonly outcome: "ok" | "failed" | "cancelled";
}

export interface VoiceStageTimingOptions {
  /** Defaults to performance.now(), never wall time. Inject a monotonic clock for tests. */
  readonly now?: () => number;
  /** Best-effort observation only: failures cannot alter the voice operation. */
  readonly onTiming?: (event: VoiceStageTimingEvent) => void;
}

/** One timeline per sink (or standalone refine call), with no content/route state. */
export class VoiceStageTimer {
  readonly #options: VoiceStageTimingOptions;
  #last = 0;
  #origin: number | undefined;
  #active: { stage: VoiceStageTimingEvent["stage"]; startedAt: number } | undefined;
  #stopped = false;

  constructor(options: VoiceStageTimingOptions) {
    // Do not retain the sink/refiner's full options (which also contain secrets).
    this.#options = { now: options.now, onTiming: options.onTiming };
  }

  readonly now = (): number => {
    const value = (this.#options.now ?? (() => performance.now()))();
    // A faulty injected clock must not generate NaN/negative or regressing metrics.
    if (Number.isFinite(value)) this.#last = Math.max(this.#last, value);
    return this.#last;
  };

  begin(stage: VoiceStageTimingEvent["stage"]): void {
    if (this.#stopped) return;
    const startedAt = this.now();
    this.#origin ??= startedAt;
    this.#active = { stage, startedAt };
  }

  end(outcome: VoiceStageTimingEvent["outcome"]): void {
    if (outcome !== "ok") this.#stopped = true;
    const active = this.#active;
    if (!active) return;
    this.#active = undefined; // Clear before invoking observers; never emit twice.
    const endedAt = this.now();
    const event: VoiceStageTimingEvent = Object.freeze({ stage: active.stage,
      durationMs: endedAt - active.startedAt, elapsedMs: endedAt - this.#origin!, outcome });
    try {
      // Also isolate an async observer accidentally passed to the void callback.
      Promise.resolve(this.#options.onTiming?.(event)).catch(() => undefined);
    } catch { /* Diagnostics must never affect delivery or leak observer errors. */ }
  }
}

export interface DictionaryRule {
  readonly heard: string;
  readonly canonical: string;
  readonly protected: boolean;
}

export interface DictionaryChange {
  readonly from: string;
  readonly to: string;
}

export interface NormalizedTranscript {
  readonly rawTranscript: string;
  readonly normalizedTranscript: string;
  readonly changes: readonly DictionaryChange[];
  readonly protectedTokens: readonly string[];
}

export interface RefinedVoiceDraft {
  readonly prompt: string;
  readonly summary: string;
  readonly assumptions: readonly string[];
  readonly unresolved: readonly string[];
}

export interface VoiceReviewBundle extends NormalizedTranscript, RefinedVoiceDraft {
  readonly mustReview: true;
}

/**
 * Short dictation is already normalized by the local dictionary and normally
 * needs no semantic rewrite. Returning it unchanged avoids a network round trip
 * while preserving every word and protected token exactly.
 */
export function createLocalShortDraft(
  normalized: NormalizedTranscript,
  maximumCharacters: number,
): RefinedVoiceDraft | null {
  const prompt = normalized.normalizedTranscript.trim();
  if (!Number.isSafeInteger(maximumCharacters) || maximumCharacters <= 0 ||
      !prompt || Array.from(prompt).length > maximumCharacters || /[\r\n]/u.test(prompt)) return null;
  return {
    prompt,
    summary: Array.from(prompt).slice(0, 160).join(""),
    assumptions: [],
    unresolved: [],
  };
}

export function normalizeTranscript(rawTranscript: string, rules: readonly DictionaryRule[]): NormalizedTranscript {
  let normalizedTranscript = rawTranscript;
  const changes: DictionaryChange[] = [];
  const protectedTokens: string[] = [];
  for (const rule of rules) {
    if (!rule.heard || !normalizedTranscript.includes(rule.heard)) continue;
    normalizedTranscript = normalizedTranscript.replaceAll(rule.heard, rule.canonical);
    changes.push({ from: rule.heard, to: rule.canonical });
    if (rule.protected) protectedTokens.push(rule.canonical);
  }
  return { rawTranscript, normalizedTranscript, changes, protectedTokens };
}

export function createVoiceReviewBundle(
  normalized: NormalizedTranscript,
  refined: RefinedVoiceDraft,
): VoiceReviewBundle {
  for (const token of normalized.protectedTokens) {
    if (!refined.prompt.includes(token)) throw new Error(`Refiner changed or removed protected token: ${token}`);
  }
  return { ...normalized, ...refined, mustReview: true };
}
