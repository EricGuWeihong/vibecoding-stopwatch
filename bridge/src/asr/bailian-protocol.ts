import type { BailianAsrConfig } from "./bailian-config.ts";

/**
 * Bailian accepts Opus only inside an Ogg container. The declared sample rate
 * stays the capture rate: the 48kHz in an Opus stream is its internal granule
 * clock, not the input rate.
 */
export type BailianAudioFormat = "pcm" | "opus";

export interface BailianRunTaskOptions {
  readonly taskId: string;
  readonly vocabularyId?: string;
  readonly languageHint?: string;
  readonly context?: readonly BailianContextMessage[];
  readonly audioFormat?: BailianAudioFormat;
}

export interface BailianContextMessage {
  readonly role: "user" | "assistant";
  readonly content: readonly [{ readonly type: "input_text" | "text"; readonly text: string }];
}

export function buildBailianRunTask(
  config: BailianAsrConfig,
  options: BailianRunTaskOptions,
): Readonly<Record<string, unknown>> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(options.taskId)) {
    throw new Error("Bailian taskId must be a UUID");
  }
  const audioFormat = options.audioFormat ?? "pcm";
  if (audioFormat !== "pcm" && audioFormat !== "opus") {
    throw new Error("Unsupported Bailian audio format");
  }
  const parameters: Record<string, unknown> = {
    format: audioFormat,
    sample_rate: 16_000,
    semantic_punctuation_enabled: false,
  };
  if (options.vocabularyId) parameters.vocabulary_id = options.vocabularyId;
  if (options.languageHint) parameters.language_hints = [options.languageHint];
  const context = options.context ?? [];
  const userCount = context.filter((message) => message.role === "user").length;
  const assistantCount = context.length - userCount;
  if (userCount > 5 || assistantCount > 5) {
    throw new Error("Bailian context exceeds the documented 5 user + 5 assistant limit");
  }
  for (let index = 0; index < context.length; index += 1) {
    const message = context[index];
    const expectedType = message.role === "user" ? "input_text" : "text";
    if (message.content[0].type !== expectedType) throw new Error("Bailian context role/content type mismatch");
    if (index > 0 && message.role === context[index - 1]?.role) {
      throw new Error("Bailian context must alternate user and assistant messages");
    }
  }
  return {
    header: { action: "run-task", task_id: options.taskId, streaming: "duplex" },
    payload: {
      task_group: "audio",
      task: "asr",
      function: "recognition",
      model: config.model,
      parameters,
      input: context.length === 0 ? {} : { context },
    },
  };
}

export function buildBailianFinishTask(taskId: string): Readonly<Record<string, unknown>> {
  return {
    header: { action: "finish-task", task_id: taskId, streaming: "duplex" },
    payload: { input: {} },
  };
}

export type BailianServerEvent =
  | { readonly type: "started"; readonly taskId: string }
  | { readonly type: "partial" | "final"; readonly taskId: string; readonly sentenceId: number; readonly text: string }
  | { readonly type: "heartbeat"; readonly taskId: string }
  | { readonly type: "finished"; readonly taskId: string }
  | { readonly type: "failed"; readonly taskId: string; readonly code: string; readonly message: string };

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("Invalid Bailian event object");
  return value as Record<string, unknown>;
}

function stringField(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length > 16 * 1024) throw new Error(`Invalid Bailian field: ${name}`);
  return value;
}

export function parseBailianServerEvent(value: unknown): BailianServerEvent {
  const root = record(value);
  const header = record(root.header);
  const event = stringField(header.event, "header.event");
  const taskId = stringField(header.task_id, "header.task_id");
  if (event === "task-started") return { type: "started", taskId };
  if (event === "task-finished") return { type: "finished", taskId };
  if (event === "task-failed") {
    return {
      type: "failed",
      taskId,
      code: stringField(header.error_code, "header.error_code"),
      message: stringField(header.error_message, "header.error_message"),
    };
  }
  if (event === "result-generated") {
    const payload = record(root.payload);
    const output = record(payload.output);
    const sentence = record(output.sentence);
    if (sentence.heartbeat === true) return { type: "heartbeat", taskId };
    if (!Number.isSafeInteger(sentence.sentence_id) || Number(sentence.sentence_id) < 0 ||
        Number(sentence.sentence_id) > 4095 || typeof sentence.sentence_end !== "boolean") {
      throw new Error("Invalid Bailian sentence metadata");
    }
    return {
      type: sentence.sentence_end ? "final" : "partial",
      taskId,
      sentenceId: sentence.sentence_id,
      text: stringField(sentence.text, "payload.output.sentence.text"),
    };
  }
  throw new Error(`Unsupported Bailian event: ${event}`);
}
