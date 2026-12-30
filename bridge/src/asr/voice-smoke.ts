import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { BailianChatRefiner, bailianChatEndpoint } from "./bailian-chat-refiner.ts";
import { readBailianApiKey, readBailianAsrConfig } from "./bailian-config.ts";
import { type BailianAudioFormat, buildBailianFinishTask, buildBailianRunTask, parseBailianServerEvent } from "./bailian-protocol.ts";
import { resolveVoiceRuntimeEnvironment } from "./voice-user-config.ts";
import { WsBailianSocketFactory } from "./ws-bailian-socket.ts";
import { defaultVoiceRuntimeConfigPath } from "../runtime/user-config-paths.ts";

interface VoiceSmokeArguments {
  readonly configPath: string;
  readonly audioPath: string;
}

function parseArguments(argv: readonly string[]): VoiceSmokeArguments {
  let config = defaultVoiceRuntimeConfigPath();
  let audioPath = "";
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("Usage: bridge:voice-smoke --audio FILE [--config FILE]");
    if (key === "--config" && config === defaultVoiceRuntimeConfigPath()) config = resolve(value);
    else if (key === "--audio" && !audioPath) audioPath = resolve(value);
    else throw new Error("Usage: bridge:voice-smoke --audio FILE [--config FILE]");
  }
  if (!audioPath) throw new Error("Usage: bridge:voice-smoke --audio FILE [--config FILE]");
  return { configPath: config, audioPath };
}

function uint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function uint16(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true);
}

export function decodeSmokeAudio(path: string, bytes: Uint8Array): Uint8Array {
  let pcm = bytes;
  if (extname(path).toLowerCase() === ".wav") {
    if (bytes.byteLength < 44 || Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "RIFF" ||
        Buffer.from(bytes.subarray(8, 12)).toString("ascii") !== "WAVE") {
      throw new Error("Smoke audio is not a valid WAV file");
    }
    let formatValid = false;
    let data: Uint8Array | undefined;
    for (let offset = 12; offset + 8 <= bytes.byteLength;) {
      const type = Buffer.from(bytes.subarray(offset, offset + 4)).toString("ascii");
      const length = uint32(bytes, offset + 4);
      const start = offset + 8;
      const end = start + length;
      if (end > bytes.byteLength) throw new Error("Smoke WAV chunk is truncated");
      if (type === "fmt " && length >= 16) {
        formatValid = uint16(bytes, start) === 1 && uint16(bytes, start + 2) === 1 &&
          uint32(bytes, start + 4) === 16_000 && uint16(bytes, start + 12) === 2 &&
          uint16(bytes, start + 14) === 16;
      }
      if (type === "data") data = bytes.subarray(start, end);
      offset = end + (length & 1);
    }
    if (!formatValid || !data) throw new Error("Smoke WAV must be PCM S16LE, 16 kHz, mono");
    pcm = data;
  } else if (extname(path).toLowerCase() === ".opus") {
    // Already an Ogg/Opus container: the PCM-domain checks below do not apply.
    if (bytes.byteLength < 4 || Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "OggS") {
      throw new Error("Smoke Opus audio must be an Ogg container");
    }
    return bytes;
  } else if (extname(path).toLowerCase() !== ".pcm") {
    throw new Error("Smoke audio must be a .wav, .pcm or .opus file");
  }
  if (pcm.byteLength < 3_200 || pcm.byteLength > 320_000 || (pcm.byteLength & 1) !== 0) {
    throw new Error("Smoke PCM must contain 0.1 to 10 seconds of 16 kHz S16LE mono audio");
  }
  let audibleSamples = 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let offset = 0; offset < pcm.byteLength; offset += 2) {
    if (Math.abs(view.getInt16(offset, true)) >= 64) audibleSamples += 1;
  }
  if (audibleSamples < 160) throw new Error("Smoke PCM is silent");
  return pcm;
}

export async function runVoiceSmoke(
  environment: NodeJS.ProcessEnv,
  socketFactory = new WsBailianSocketFactory(),
  fetchImplementation: typeof fetch = fetch,
  pcm: Uint8Array,
  audioFormat: BailianAudioFormat = "pcm",
): Promise<void> {
  const asr = readBailianAsrConfig(environment);
  const apiKey = readBailianApiKey(environment);
  const workspaceId = environment.DASHSCOPE_WORKSPACE_ID!.trim();
  const taskId = randomUUID();
  const socket = await socketFactory.connect({ url: asr.endpoint, headers: {
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": "VibeCoding-Bridge/0.1",
    "X-DashScope-WorkSpace": workspaceId,
  } });
  process.stdout.write("ASR_HANDSHAKE OK\n");
  try {
    await socket.sendText(JSON.stringify(buildBailianRunTask(asr, {
      taskId, languageHint: environment.VIBECODING_ASR_LANGUAGE?.trim() || "zh",
      vocabularyId: environment.VIBECODING_ASR_VOCABULARY_ID?.trim() || undefined,
      audioFormat,
    })));
    const started = parseBailianServerEvent(await socket.receive(15_000));
    if (started.taskId !== taskId) throw new Error("ASR task identity mismatch");
    if (started.type === "failed") throw new Error(`ASR task failed: ${started.code}`);
    if (started.type !== "started") throw new Error("ASR task start was not acknowledged");
    // PCM is paced at real time (3200B = 100ms); Opus is ~8x smaller, so the
    // same byte cadence would stretch the clip and trip the server idle timer.
    const blockBytes = audioFormat === "opus" ? 800 : 3_200;
    for (let offset = 0; offset < pcm.byteLength; offset += blockBytes) {
      await socket.sendBinary(pcm.subarray(offset, Math.min(offset + blockBytes, pcm.byteLength)));
      if (offset + blockBytes < pcm.byteLength) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      }
    }
    await socket.sendText(JSON.stringify(buildBailianFinishTask(taskId)));
    while (true) {
      const event = parseBailianServerEvent(await socket.receive(45_000));
      if (event.taskId !== taskId) throw new Error("ASR task identity mismatch");
      if (event.type === "failed") throw new Error(`ASR task failed: ${event.code}`);
      if (event.type === "finished") break;
    }
    process.stdout.write("ASR_TASK OK\n");
  } finally {
    await socket.close();
  }

  const model = environment.VIBECODING_REFINER_MODEL?.trim();
  if (!model) throw new Error("VIBECODING_REFINER_MODEL is not configured");
  const refiner = new BailianChatRefiner({
    endpoint: bailianChatEndpoint(workspaceId, "cn-beijing"), apiKey, model,
    fetch: fetchImplementation,
  });
  await refiner.refine({
    rawTranscript: "请运行测试", normalizedTranscript: "请运行测试", protectedTokens: [],
    target: { hostId: "smoke", provider: "codex", sessionId: "smoke", leaseEpoch: 1 },
  });
  process.stdout.write("REFINER OK\nVOICE_CLOUD READY\n");
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArguments(argv);
  const profile = await resolveVoiceRuntimeEnvironment(options.configPath);
  if (profile.source === "disabled") throw new Error("Bailian Voice is not configured");
  const audio = decodeSmokeAudio(options.audioPath, await readFile(options.audioPath));
  const audioFormat: BailianAudioFormat =
    options.audioPath.toLowerCase().endsWith(".opus") ? "opus" : "pcm";
  await runVoiceSmoke(profile.environment, new WsBailianSocketFactory(), fetch, audio, audioFormat);
}

export const voiceSmokeTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding Voice smoke failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
