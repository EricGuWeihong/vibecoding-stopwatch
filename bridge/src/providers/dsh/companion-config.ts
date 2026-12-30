import { posix, win32 } from "node:path";

import { readPrivateFile } from "../../runtime/secure-file.ts";
import { assertHighEntropyToken } from "./companion-token.ts";

export interface DshCompanionConfig {
  readonly version: 1;
  readonly enabled: true;
  readonly port: number;
  readonly tokenPath: string;
}

export function parseDshCompanionConfig(value: unknown): DshCompanionConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid DSH Companion config");
  const config = value as Record<string, unknown>;
  if (Object.keys(config).sort().join(",") !== "enabled,port,tokenPath,version" ||
      config.version !== 1 || config.enabled !== true || !Number.isInteger(config.port) ||
      Number(config.port) < 1024 || Number(config.port) > 65535 || typeof config.tokenPath !== "string" ||
      config.tokenPath.length === 0 || config.tokenPath.length > 1_024 || /[\x00\r\n]/u.test(config.tokenPath)) {
    throw new Error("Invalid DSH Companion config fields");
  }
  // A relative path would be resolved against whatever directory the Bridge was started from.
  if (!win32.isAbsolute(config.tokenPath) && !posix.isAbsolute(config.tokenPath)) {
    throw new Error("DSH Companion config tokenPath must be an absolute path");
  }
  return config as unknown as DshCompanionConfig;
}

export async function loadDshCompanionConfig(
  path: string,
  targetPlatform: NodeJS.Platform = process.platform,
): Promise<{ readonly port: number; readonly token: string } | null> {
  // The config names the token file, so it gets the same protection as the
  // token: whoever can rewrite it can point the Bridge at a token of their own.
  let bytes: Buffer;
  try {
    bytes = await readPrivateFile(path, 16 * 1_024, targetPlatform);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("DSH Companion config is not valid JSON");
  }
  const config = parseDshCompanionConfig(value);
  const token = (await readPrivateFile(config.tokenPath, 512, targetPlatform)).toString("utf8").trim();
  assertHighEntropyToken(token);
  return { port: config.port, token };
}
