import { BailianChatRefiner, bailianChatEndpoint } from "./bailian-chat-refiner.ts";
import { readBailianApiKey, readBailianAsrConfig } from "./bailian-config.ts";
import { BailianRealtimeVoiceSink, type BailianRealtimeSocketFactory,
  type VoiceDraftRefiner } from "./bailian-realtime-sink.ts";
import type { DictionaryRule, VoiceStageTimingOptions } from "./voice-review.ts";
import { WsBailianSocketFactory } from "./ws-bailian-socket.ts";
import type { VoicePcmSink, VoicePcmStart } from "../voice/pcm-session.ts";
import type { WatchExchangeContext } from "../service/watch-exchange-service.ts";

function dictionary(value: string | undefined): readonly DictionaryRule[] {
  if (!value) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error("VIBECODING_VOICE_DICTIONARY_JSON is invalid JSON"); }
  if (!Array.isArray(parsed) || parsed.length > 200 || !parsed.every((rule) => rule && typeof rule === "object" &&
      !Array.isArray(rule) && Object.keys(rule).sort().join(",") === "canonical,heard,protected" &&
      typeof rule.heard === "string" && rule.heard.length > 0 && rule.heard.length <= 80 &&
      typeof rule.canonical === "string" && rule.canonical.length > 0 && rule.canonical.length <= 80 &&
      typeof rule.protected === "boolean")) {
    throw new Error("VIBECODING_VOICE_DICTIONARY_JSON has invalid rules");
  }
  return parsed as DictionaryRule[];
}

export interface VoiceRuntimeOptions extends VoiceStageTimingOptions {
  /** Optional adapters for offline verification; omitted adapters retain production behavior. */
  readonly socketFactory?: BailianRealtimeSocketFactory;
  readonly refiner?: VoiceDraftRefiner;
}

function localRefineMaximum(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 80;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 400) {
    throw new Error("VIBECODING_LOCAL_REFINE_MAX_CHARS is invalid");
  }
  return parsed;
}

export function createVoiceSinkFactoryFromEnvironment(environment: NodeJS.ProcessEnv = process.env,
  options: VoiceRuntimeOptions = {}):
  ((start: VoicePcmStart, context: WatchExchangeContext) => VoicePcmSink) | undefined {
  if (environment.VIBECODING_VOICE_ENABLE !== "true") return undefined;
  const config = readBailianAsrConfig(environment);
  const apiKey = readBailianApiKey(environment);
  const model = environment.VIBECODING_REFINER_MODEL?.trim();
  if (!model) throw new Error("VIBECODING_REFINER_MODEL is required when voice is enabled");
  const rules = dictionary(environment.VIBECODING_VOICE_DICTIONARY_JSON);
  const vocabularyId = environment.VIBECODING_ASR_VOCABULARY_ID?.trim() || undefined;
  const languageHint = environment.VIBECODING_ASR_LANGUAGE?.trim() || "zh";
  const localRefineMaxChars = localRefineMaximum(environment.VIBECODING_LOCAL_REFINE_MAX_CHARS);
  if (vocabularyId && !/^[a-zA-Z0-9_-]{1,128}$/u.test(vocabularyId)) {
    throw new Error("VIBECODING_ASR_VOCABULARY_ID is invalid");
  }
  if (!/^[a-z]{2}(?:-[A-Z]{2})?$/u.test(languageHint)) {
    throw new Error("VIBECODING_ASR_LANGUAGE is invalid");
  }
  const refiner = options.refiner ?? new BailianChatRefiner({ endpoint: bailianChatEndpoint(
    environment.DASHSCOPE_WORKSPACE_ID!.trim(), environment.DASHSCOPE_REGION as "cn-beijing"),
    apiKey, model });
  const socketFactory = options.socketFactory ?? new WsBailianSocketFactory();
  return () => new BailianRealtimeVoiceSink({ config, apiKey, socketFactory, refiner,
    dictionary: rules, vocabularyId, languageHint, localRefineMaxChars, now: options.now,
    // Phase timings are the only way to tell a slow transcription apart from a
    // slow refinement without reflashing the Watch.
    onTiming: options.onTiming ?? (({ stage, durationMs, elapsedMs, outcome }) => {
      process.stderr.write(`VibeCoding Voice ${stage} ${outcome} in ${Math.round(durationMs)}ms elapsed=${Math.round(elapsedMs)}ms\n`);
    }) });
}
