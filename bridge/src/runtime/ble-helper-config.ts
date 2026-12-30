import { createHash } from "node:crypto";
import { access, lstat, readFile } from "node:fs/promises";
import { readPrivateFile } from "./secure-file.ts";
import { platform } from "node:os";
import { isAbsolute, win32 } from "node:path";

export interface BleHelperConfig {
  readonly executablePath: string;
  readonly executableSha256: string;
}

/**
 * What the pinned hash does and does not protect against.
 *
 * It catches a helper that is not the one that was configured: a different
 * build, an update that replaced it, a file swapped in by another program. It
 * is checked immediately before every launch and once more straight after.
 *
 * It is not a defence against a program already running as the same user that
 * is deliberately racing the check - such a program can replace the file in the
 * instant between the check and the launch, and can equally edit the pinned
 * hash itself. The helper cannot be run from a private copy to close that gap:
 * its Bluetooth permission is tied to its installed location (the app bundle on
 * macOS, the package on Windows).
 */
export async function verifyBleHelperExecutable(
  executablePath: string,
  executableSha256: string,
): Promise<void> {
  const metadata = await lstat(executablePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 ||
      metadata.size > 64 * 1024 * 1024 || (process.platform !== "win32" && (metadata.mode & 0o022) !== 0)) {
    throw new Error("BLE helper must be a bounded, non-symlink executable that is not group/other writable");
  }
  const actual = createHash("sha256").update(await readFile(executablePath)).digest("hex");
  if (actual !== executableSha256) throw new Error("BLE helper executable does not match its pinned SHA-256");
}

function absoluteForPlatform(value: string, targetPlatform: NodeJS.Platform): boolean {
  return targetPlatform === "win32" ? win32.isAbsolute(value) : isAbsolute(value);
}

export async function loadBleHelperConfig(
  path: string,
  targetPlatform: NodeJS.Platform = platform(),
): Promise<BleHelperConfig | null> {
  // The file names a program the Bridge will run, so it is held to the same
  // standard as a key: a regular file, owned by and writable only by this user.
  let bytes: Buffer;
  try { bytes = await readPrivateFile(path, 4 * 1024, targetPlatform); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > 4 * 1024) throw new Error("Invalid BLE helper config size");
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("BLE helper config is not valid JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid BLE helper config");
  const config = value as Record<string, unknown>;
  if (Object.keys(config).sort().join(",") !== "executablePath,executableSha256,version" || config.version !== 2 ||
      typeof config.executablePath !== "string" || config.executablePath.length === 0 ||
      config.executablePath.length > 2_048 || /[\x00\r\n]/u.test(config.executablePath) ||
      typeof config.executableSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(config.executableSha256) ||
      !absoluteForPlatform(config.executablePath, targetPlatform)) throw new Error("Invalid BLE helper config fields");
  if (targetPlatform !== "darwin" && targetPlatform !== "win32") throw new Error("BLE helper is unsupported on this platform");
  await access(config.executablePath);
  if (targetPlatform === process.platform) {
    await verifyBleHelperExecutable(config.executablePath, config.executableSha256);
  }
  return { executablePath: config.executablePath, executableSha256: config.executableSha256 };
}

/**
 * A helper named by `VIBECODING_BLE_HELPER`. The environment variable is not
 * exempt from the pin: it must come with `VIBECODING_BLE_HELPER_SHA256`, and
 * the two are checked exactly as a configured helper is.
 */
export function bleHelperFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  targetPlatform: NodeJS.Platform = platform(),
): BleHelperConfig | null {
  const executablePath = environment.VIBECODING_BLE_HELPER;
  if (!executablePath) return null;
  if (executablePath.length > 2_048 || /[\x00\r\n]/u.test(executablePath) ||
      !absoluteForPlatform(executablePath, targetPlatform)) {
    throw new Error("VIBECODING_BLE_HELPER must be an absolute path");
  }
  const executableSha256 = environment.VIBECODING_BLE_HELPER_SHA256?.trim().toLowerCase();
  if (!executableSha256 || !/^[a-f0-9]{64}$/u.test(executableSha256)) {
    throw new Error("VIBECODING_BLE_HELPER requires VIBECODING_BLE_HELPER_SHA256, " +
      "the SHA-256 of that executable as 64 hexadecimal characters");
  }
  return { executablePath, executableSha256 };
}
