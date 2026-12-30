import { readFile } from "node:fs/promises";
import { readPrivateFile } from "../../runtime/secure-file.ts";

export interface ClaudePermissionHookConfig {
  readonly version: 1;
  readonly enabled: true;
  readonly port: number;
  readonly tokenPath: string;
}

export function parseClaudePermissionHookConfig(value: unknown): ClaudePermissionHookConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid Claude Hook config");
  const config = value as Record<string, unknown>;
  if (Object.keys(config).sort().join(",") !== "enabled,port,tokenPath,version" ||
      config.version !== 1 || config.enabled !== true || !Number.isInteger(config.port) ||
      Number(config.port) < 1024 || Number(config.port) > 65535 || typeof config.tokenPath !== "string" ||
      config.tokenPath.length === 0 || config.tokenPath.length > 1_024 || /[\x00\r\n]/u.test(config.tokenPath)) {
    throw new Error("Invalid Claude Hook config fields");
  }
  return config as unknown as ClaudePermissionHookConfig;
}

export async function loadClaudePermissionHookConfig(
  path: string,
  targetPlatform: NodeJS.Platform = process.platform,
): Promise<{ readonly port: number; readonly token: string } | null> {
  let bytes: Buffer;
  try { bytes = await readFile(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1_024) throw new Error("Invalid Claude Hook config size");
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Claude Hook config is not valid JSON"); }
  const config = parseClaudePermissionHookConfig(value);
  const token = (await readPrivateFile(config.tokenPath, 512, targetPlatform)).toString("utf8").trim();
  if (token.length < 43 || token.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(token)) {
    throw new Error("Invalid Claude Hook token");
  }
  return { port: config.port, token };
}
