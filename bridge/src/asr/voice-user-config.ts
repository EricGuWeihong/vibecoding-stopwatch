import { readFile } from "node:fs/promises";
import { readPrivateFile } from "../runtime/secure-file.ts";
import { revealStoredSecret } from "../runtime/secret-protection.ts";

export interface VoiceUserConfig {
  readonly version: 2;
  readonly enabled: true;
  readonly workspaceId: string;
  readonly region: "cn-beijing";
  readonly refinerModel: string;
  readonly apiKeySource: "environment" | "file";
  readonly apiKeyPath?: string;
  readonly language?: string;
  readonly vocabularyId?: string;
  readonly dictionaryPath?: string;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) && keys.every((key) => allowed.includes(key));
}

export function parseVoiceUserConfig(value: unknown): VoiceUserConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Voice config");
  const config = value as Record<string, unknown>;
  const required = ["version", "enabled", "workspaceId", "region", "refinerModel", "apiKeySource"];
  const allowed = [...required, "apiKeyPath", "language", "vocabularyId", "dictionaryPath"];
  if (!exactKeys(config, allowed, required) || config.version !== 2 || config.enabled !== true ||
      typeof config.workspaceId !== "string" || !/^[a-zA-Z0-9-]+$/u.test(config.workspaceId) ||
      config.region !== "cn-beijing" ||
      typeof config.refinerModel !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/u.test(config.refinerModel) ||
      (config.apiKeySource !== "environment" && config.apiKeySource !== "file") ||
      (config.apiKeySource === "file" && (typeof config.apiKeyPath !== "string" ||
        config.apiKeyPath.length === 0 || config.apiKeyPath.length > 1_024)) ||
      (config.apiKeySource === "environment" && config.apiKeyPath !== undefined) ||
      (config.language !== undefined && (typeof config.language !== "string" ||
        !/^[a-z]{2}(?:-[A-Z]{2})?$/u.test(config.language))) ||
      (config.vocabularyId !== undefined && (typeof config.vocabularyId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/u.test(config.vocabularyId))) ||
      (config.dictionaryPath !== undefined && (typeof config.dictionaryPath !== "string" ||
        config.dictionaryPath.length === 0 || config.dictionaryPath.length > 1_024))) {
    throw new Error("Invalid Voice config fields");
  }
  return config as unknown as VoiceUserConfig;
}

async function privateSecret(path: string, targetPlatform: NodeJS.Platform): Promise<string> {
  // On Windows the file holds a DPAPI blob; a plain key written by an earlier
  // version, or on another platform, is read as it is.
  const stored = (await readPrivateFile(path, 16 * 1_024, targetPlatform)).toString("utf8").trim();
  const key = await revealStoredSecret(stored);
  if (!key || key.length > 1_024 || /[\x00\r\n]/u.test(key)) throw new Error("Invalid Bailian API key");
  return key;
}

export async function loadPrivateBailianApiKey(
  path: string,
  targetPlatform: NodeJS.Platform = process.platform,
): Promise<string> {
  return await privateSecret(path, targetPlatform);
}

export async function loadVoiceRuntimeEnvironmentFile(
  path: string,
  targetPlatform: NodeJS.Platform = process.platform,
  hostEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<NodeJS.ProcessEnv> {
  const bytes = await readFile(path);
  if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1_024) throw new Error("Invalid Voice config size");
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Voice config is not valid JSON"); }
  const config = parseVoiceUserConfig(parsed);
  const apiKey = config.apiKeySource === "file"
    ? await loadPrivateBailianApiKey(config.apiKeyPath!, targetPlatform)
    : hostEnvironment.DASHSCOPE_API_KEY?.trim();
  if (!apiKey || apiKey.length > 1_024 || /[\x00\r\n]/u.test(apiKey)) {
    throw new Error(config.apiKeySource === "environment"
      ? "DASHSCOPE_API_KEY is not configured for the Voice profile"
      : "Invalid Bailian API key");
  }
  let dictionaryJson: string | undefined;
  if (config.dictionaryPath) {
    const dictionary = await readFile(config.dictionaryPath);
    if (dictionary.byteLength === 0 || dictionary.byteLength > 64 * 1_024) {
      throw new Error("Invalid Voice dictionary size");
    }
    dictionaryJson = dictionary.toString("utf8");
  }
  return {
    VIBECODING_VOICE_ENABLE: "true",
    DASHSCOPE_WORKSPACE_ID: config.workspaceId,
    DASHSCOPE_REGION: config.region,
    DASHSCOPE_API_KEY: apiKey,
    VIBECODING_REFINER_MODEL: config.refinerModel,
    ...(config.language ? { VIBECODING_ASR_LANGUAGE: config.language } : {}),
    ...(config.vocabularyId ? { VIBECODING_ASR_VOCABULARY_ID: config.vocabularyId } : {}),
    ...(dictionaryJson ? { VIBECODING_VOICE_DICTIONARY_JSON: dictionaryJson } : {}),
  };
}

export async function loadVoiceRuntimeEnvironmentIfPresent(path: string): Promise<NodeJS.ProcessEnv> {
  try {
    return await loadVoiceRuntimeEnvironmentFile(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
}

export interface ResolvedVoiceRuntimeEnvironment {
  readonly source: "environment" | "file" | "disabled";
  readonly environment: NodeJS.ProcessEnv;
}

export async function resolveVoiceRuntimeEnvironment(
  path: string,
  hostEnvironment: NodeJS.ProcessEnv = process.env,
  targetPlatform: NodeJS.Platform = process.platform,
): Promise<ResolvedVoiceRuntimeEnvironment> {
  if (hostEnvironment.VIBECODING_VOICE_ENABLE !== undefined) {
    return hostEnvironment.VIBECODING_VOICE_ENABLE === "true"
      ? { source: "environment", environment: { ...hostEnvironment } }
      : { source: "disabled", environment: { VIBECODING_VOICE_ENABLE: hostEnvironment.VIBECODING_VOICE_ENABLE } };
  }
  try {
    return { source: "file", environment: {
      ...hostEnvironment,
      ...await loadVoiceRuntimeEnvironmentFile(path, targetPlatform, hostEnvironment),
    } };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { source: "disabled", environment: {} };
    }
    throw error;
  }
}
