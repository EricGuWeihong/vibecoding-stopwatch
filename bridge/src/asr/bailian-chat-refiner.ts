import type { VoiceDraftRefiner } from "./bailian-realtime-sink.ts";
import { VoiceStageTimer, type RefinedVoiceDraft, type VoiceStageTimingOptions } from "./voice-review.ts";
import { sanitizeDictationText } from "../voice/dictation-text.ts";

export interface BailianChatRefinerOptions extends VoiceStageTimingOptions {
  readonly endpoint: URL;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

function textArray(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 8 || !value.every(
    (item) => typeof item === "string" && item.length <= 160)) {
    throw new Error(`Bailian refiner returned invalid ${name}`);
  }
  return value;
}

function parseDraft(content: unknown): RefinedVoiceDraft {
  if (typeof content !== "string" || content.length === 0 || content.length > 8_192) {
    throw new Error("Bailian refiner returned invalid content");
  }
  let value: unknown;
  try { value = JSON.parse(content); } catch { throw new Error("Bailian refiner returned invalid JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Bailian refiner returned invalid draft");
  const draft = value as Record<string, unknown>;
  if (Object.keys(draft).sort().join(",") !== "assumptions,prompt,summary,unresolved" ||
      typeof draft.prompt !== "string" || draft.prompt.length === 0 || draft.prompt.length > 4_000 ||
      typeof draft.summary !== "string" || draft.summary.length === 0 || draft.summary.length > 160) {
    throw new Error("Bailian refiner returned invalid draft");
  }
  // The model's output becomes keystrokes: control characters and line breaks
  // are removed before the draft can be reviewed or delivered.
  const prompt = sanitizeDictationText(draft.prompt);
  const summary = sanitizeDictationText(draft.summary);
  if (prompt.length === 0 || summary.length === 0) throw new Error("Bailian refiner returned invalid draft");
  return { prompt, summary,
    assumptions: textArray(draft.assumptions, "assumptions"),
    unresolved: textArray(draft.unresolved, "unresolved") };
}

export class BailianChatRefiner implements VoiceDraftRefiner {
  readonly #options: BailianChatRefinerOptions;

  constructor(options: BailianChatRefinerOptions) {
    if (options.endpoint.protocol !== "https:" || !options.endpoint.pathname.endsWith("/chat/completions") ||
        !options.apiKey.trim() || !/^[a-zA-Z0-9._-]{1,128}$/u.test(options.model)) {
      throw new Error("Invalid Bailian Chat refiner configuration");
    }
    this.#options = options;
  }

  async refine(input: Parameters<VoiceDraftRefiner["refine"]>[0]): Promise<RefinedVoiceDraft> {
    // Per-call state: this refiner can be shared by concurrent sinks. Runtime
    // observes the sink timeline instead, so it never counts this phase twice.
    const timing = new VoiceStageTimer(this.#options);
    timing.begin("refine_complete");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 30_000);
    try {
      const response = await (this.#options.fetch ?? fetch)(this.#options.endpoint, {
        method: "POST", signal: controller.signal,
        headers: { Authorization: `Bearer ${this.#options.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.#options.model,
          response_format: { type: "json_object" },
          enable_thinking: false,
          temperature: 0.1,
          messages: [
            { role: "system", content: "你是编程语音指令整理器。保持用户意图、路径、代码、命令和受保护词不变；只消除口语赘词、补齐标点并整理为可执行提示。不得自行执行、扩展权限或补造事实。以 JSON 输出且仅含 prompt、summary、assumptions、unresolved。" },
            // Only the words to tidy leave the machine. The routing target
            // (host id, session id, lease epoch) says nothing about how to
            // punctuate a sentence and is deliberately not sent.
            { role: "user", content: JSON.stringify({
              transcript: input.normalizedTranscript,
              rawTranscript: input.rawTranscript,
              protectedTokens: input.protectedTokens,
            }) },
          ],
        }),
      });
      if (!response.ok) throw new Error(`Bailian refiner HTTP ${response.status}`);
      const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
      const draft = parseDraft(body.choices?.[0]?.message?.content);
      timing.end("ok");
      return draft;
    } catch (error) {
      timing.end("failed");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function bailianChatEndpoint(workspaceId: string, region: "cn-beijing"): URL {
  if (!/^[a-zA-Z0-9-]+$/u.test(workspaceId)) throw new Error("Invalid DASHSCOPE_WORKSPACE_ID");
  return new URL(`https://${workspaceId}.${region}.maas.aliyuncs.com/compatible-mode/v1/chat/completions`);
}
