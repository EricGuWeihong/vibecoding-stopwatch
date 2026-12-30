import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { atomicPrivateWrite } from "../runtime/device-registry.ts";
import { protectSecretForStorage } from "../runtime/secret-protection.ts";
import { defaultBridgeConfigDirectory } from "../runtime/user-config-paths.ts";
import { loadPrivateBailianApiKey, parseVoiceUserConfig } from "./voice-user-config.ts";

interface VoiceConfigCliOptions {
  readonly configDirectory: string;
  readonly workspaceId: string;
  readonly region: "cn-beijing";
  readonly model: string;
  readonly language: string;
  readonly vocabularyId?: string;
  readonly dictionaryPath?: string;
  readonly apiKeyPath?: string;
  readonly apiKeySource: "environment" | "file";
}

const USAGE = `VibeCoding Bailian voice setup

Usage: bridge:voice-config [--workspace-id ID --region cn-beijing --model MODEL] [options]

Default: read the API key with hidden input and save it as a separate current-user private file.
Use --api-key-file PATH to reference an existing private file, or --api-key-env DASHSCOPE_API_KEY
to keep the key only in the host environment. The API key is never written to voice.json.
With no arguments, an interactive setup uses cn-beijing and qwen-flash.
`;

function parseArguments(argv: readonly string[]): VoiceConfigCliOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--") || values.has(key)) {
      throw new Error(`Invalid Voice config argument ${key ?? ""}`);
    }
    values.set(key, value);
  }
  const allowed = new Set(["--workspace-id", "--region", "--model", "--language", "--vocabulary-id",
    "--dictionary", "--api-key-file", "--api-key-env", "--config-dir"]);
  for (const key of values.keys()) if (!allowed.has(key)) throw new Error(`Unknown Voice config argument ${key}`);
  const workspaceId = values.get("--workspace-id") ?? "";
  const region = values.get("--region");
  const model = values.get("--model") ?? "";
  if (!/^[a-zA-Z0-9-]+$/u.test(workspaceId)) throw new Error("Invalid --workspace-id");
  if (region !== "cn-beijing") {
    throw new Error("Paraformer realtime ASR requires --region cn-beijing");
  }
  if (!/^[a-zA-Z0-9._-]{1,128}$/u.test(model)) throw new Error("Invalid --model");
  const configDirectory = resolve(values.get("--config-dir") ?? defaultBridgeConfigDirectory());
  const dictionary = values.get("--dictionary");
  const apiKey = values.get("--api-key-file");
  const apiKeyEnv = values.get("--api-key-env");
  if (apiKey && apiKeyEnv) throw new Error("Use only one API key source");
  if (apiKeyEnv && apiKeyEnv !== "DASHSCOPE_API_KEY") {
    throw new Error("--api-key-env must be DASHSCOPE_API_KEY");
  }
  return {
    configDirectory, workspaceId, region, model, language: values.get("--language") ?? "zh",
    apiKeySource: apiKeyEnv ? "environment" : "file",
    ...(values.get("--vocabulary-id") ? { vocabularyId: values.get("--vocabulary-id") } : {}),
    ...(dictionary ? { dictionaryPath: resolve(dictionary) } : {}),
    ...(apiKey ? { apiKeyPath: resolve(apiKey) } : {}),
  };
}

async function terminalQuestion(text: string, hidden: boolean): Promise<string> {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    throw new Error("Interactive Voice setup requires a terminal");
  }
  process.stdout.write(text);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return await new Promise<string>((resolveValue, reject) => {
    let value = "";
    const cleanup = (): void => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: Buffer | string): void => {
      for (const character of Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk) {
        if (character === "\r" || character === "\n") { cleanup(); resolveValue(value); return; }
        if (character === "\u0003" || character === "\u0004") {
          cleanup(); reject(new Error("Voice setup cancelled")); return;
        }
        if (character === "\u007f" || character === "\b") {
          if (value) {
            value = [...value].slice(0, -1).join("");
            if (!hidden) process.stdout.write("\b \b");
          }
        } else if (character >= " ") {
          value += character;
          if (!hidden) process.stdout.write(character);
        }
      }
    };
    process.stdin.on("data", onData);
  });
}

export async function main(
  argv = process.argv.slice(2),
  question: (text: string, hidden: boolean) => Promise<string> = terminalQuestion,
): Promise<void> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(USAGE);
    return;
  }
  let effectiveArguments = argv;
  if (effectiveArguments.length === 0) {
    process.stdout.write("VibeCoding Bailian Voice setup (credentials stay on this computer)\n");
    const workspaceId = (await question("Bailian Workspace ID: ", false)).trim();
    effectiveArguments = ["--workspace-id", workspaceId, "--region", "cn-beijing", "--model", "qwen-flash"];
  }
  const options = parseArguments(effectiveArguments);
  let apiKeyPath = options.apiKeyPath;
  if (options.apiKeySource === "environment") {
    const apiKey = process.env.DASHSCOPE_API_KEY?.trim();
    if (!apiKey || apiKey.length > 1_024 || /[\x00\r\n]/u.test(apiKey)) {
      throw new Error("DASHSCOPE_API_KEY is not configured in this process");
    }
  } else if (apiKeyPath) {
    await loadPrivateBailianApiKey(apiKeyPath);
  } else {
    const apiKey = (await question("Bailian API key (hidden): ", true)).trim();
    if (!apiKey || apiKey.length > 1_024 || /[\x00\r\n]/u.test(apiKey)) throw new Error("Invalid Bailian API key");
    apiKeyPath = join(options.configDirectory, "bailian-api-key");
    // Private to this user, and on Windows also encrypted for this user
    // (DPAPI), so a copy of the file is not a copy of the key.
    await atomicPrivateWrite(apiKeyPath, `${await protectSecretForStorage(apiKey)}\n`);
  }
  const config = parseVoiceUserConfig({
    version: 2, enabled: true, workspaceId: options.workspaceId, region: options.region,
    refinerModel: options.model, apiKeySource: options.apiKeySource,
    ...(apiKeyPath ? { apiKeyPath } : {}), language: options.language,
    ...(options.vocabularyId ? { vocabularyId: options.vocabularyId } : {}),
    ...(options.dictionaryPath ? { dictionaryPath: options.dictionaryPath } : {}),
  });
  const output = join(options.configDirectory, "voice.json");
  await atomicPrivateWrite(output, `${JSON.stringify(config, null, 2)}\n`);
  process.stdout.write(`Voice config saved: ${output}\nRestart VibeCoding Bridge to enable Voice.\n`);
}

export const voiceConfigCliTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding Voice setup failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
