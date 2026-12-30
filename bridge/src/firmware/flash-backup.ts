import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";

import { normalizeEspMac } from "./firmware-safety.ts";

export const FULL_STOPWATCH_FLASH_BYTES = 0x1000000;
export const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const FLASH_BACKUP_MANIFEST_NAME = "flash-backup-manifest.json";

export interface FlashBackupManifest {
  readonly version: 1;
  readonly createdAt: string;
  readonly targetMac: string;
  readonly flashBytes: number;
  readonly flashSha256: string;
  readonly backupPath: string;
  readonly toolVersion: string;
}

interface FlashBackupLocationOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

// Full Flash images contain the plaintext NVS partition (pairing keys, Wi-Fi
// credentials), so they live in a per-user data directory and never inside a
// source checkout that could be shared, zipped or committed by mistake.
export function defaultFlashBackupRoot(options: FlashBackupLocationOptions = {}): string {
  const targetPlatform = options.platform ?? platform();
  const environment = options.environment ?? process.env;
  if (targetPlatform === "win32") {
    const local = environment.LOCALAPPDATA;
    if (!local || !win32.isAbsolute(local)) throw new Error("LOCALAPPDATA is required to locate Flash backups on Windows");
    return win32.join(local, "VibeCoding", "flash-backups");
  }
  const home = options.homeDirectory ?? homedir();
  if (targetPlatform === "darwin") return posix.join(home, "Library", "Application Support", "VibeCoding", "flash-backups");
  const dataHome = environment.XDG_DATA_HOME && posix.isAbsolute(environment.XDG_DATA_HOME)
    ? environment.XDG_DATA_HOME
    : posix.join(home, ".local", "share");
  return posix.join(dataHome, "vibecoding", "flash-backups");
}

const BACKUP_DIRECTORY_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/u;

type ListDirectory = (path: string) => Promise<readonly { readonly name: string; isDirectory(): boolean }[]>;

const defaultListDirectory: ListDirectory = (path) => readdir(path, { withFileTypes: true });

// Backups are written to <root>/<ISO timestamp>/, so the lexically greatest
// timestamp directory is the most recent backup.
export async function findLatestFlashBackupManifest(
  root: string,
  listDirectory: ListDirectory = defaultListDirectory,
): Promise<string> {
  const missing = `No full Flash backup found under ${root}; run firmware:backup first or pass --backup-manifest <absolute path>`;
  let entries: Awaited<ReturnType<ListDirectory>>;
  try {
    entries = await listDirectory(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new Error(missing);
    throw error;
  }
  const latest = entries.filter((entry) => entry.isDirectory() && BACKUP_DIRECTORY_NAME.test(entry.name))
    .map((entry) => entry.name).sort().at(-1);
  if (!latest) throw new Error(missing);
  return join(root, latest, FLASH_BACKUP_MANIFEST_NAME);
}

// Splits `--backup-manifest <absolute path>` out of a flash command line so
// the remaining arguments can go through the strict flash-request parser.
export function extractBackupManifestArgument(argv: readonly string[]): {
  readonly rest: readonly string[];
  readonly backupManifestPath?: string;
} {
  const rest: string[] = [];
  let backupManifestPath: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--backup-manifest") {
      rest.push(argv[index]);
      continue;
    }
    if (backupManifestPath !== undefined || index + 1 >= argv.length || !isAbsolute(argv[index + 1])) {
      throw new Error("--backup-manifest requires one absolute path");
    }
    backupManifestPath = argv[index + 1];
    index += 1;
  }
  return { rest, backupManifestPath };
}

export function validateFlashBackupManifest(value: unknown, now = new Date()): FlashBackupManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Flash backup manifest");
  const manifest = value as Record<string, unknown>;
  if (Object.keys(manifest).sort().join(",") !== "backupPath,createdAt,flashBytes,flashSha256,targetMac,toolVersion,version" ||
      manifest.version !== 1 || typeof manifest.createdAt !== "string" || typeof manifest.targetMac !== "string" ||
      !Number.isSafeInteger(manifest.flashBytes) || typeof manifest.flashSha256 !== "string" ||
      typeof manifest.backupPath !== "string" || typeof manifest.toolVersion !== "string" || !manifest.toolVersion.trim()) {
    throw new Error("Invalid Flash backup manifest fields");
  }
  if (manifest.flashBytes !== FULL_STOPWATCH_FLASH_BYTES) throw new Error("Full Flash backup size is not 16 MiB");
  if (!/^[0-9a-f]{64}$/iu.test(manifest.flashSha256)) throw new Error("Full Flash backup SHA-256 is invalid");
  if (!isAbsolute(manifest.backupPath)) throw new Error("Full Flash backup path must be absolute");
  try {
    normalizeEspMac(manifest.targetMac);
  } catch {
    throw new Error("Full Flash backup MAC is invalid");
  }
  const createdAt = Date.parse(manifest.createdAt);
  if (!Number.isFinite(createdAt)) throw new Error("Full Flash backup timestamp is invalid");
  if (createdAt > now.getTime()) throw new Error("Full Flash backup timestamp is in the future");
  if (now.getTime() - createdAt > BACKUP_MAX_AGE_MS) throw new Error("Full Flash backup is not fresh");
  return value as FlashBackupManifest;
}

export function validateBackupForTarget(
  manifest: FlashBackupManifest,
  expectedMac: string,
  now = new Date(),
): FlashBackupManifest {
  const validated = validateFlashBackupManifest(manifest, now);
  let actual: string;
  let expected: string;
  try {
    actual = normalizeEspMac(validated.targetMac);
    expected = normalizeEspMac(expectedMac);
  } catch {
    throw new Error("Full Flash backup MAC is invalid");
  }
  if (actual !== expected) throw new Error("Full Flash backup MAC does not match target");
  return validated;
}

type LoadFile = (path: string, encoding?: "utf8") => Promise<string | Buffer>;

// Loads a backup manifest and proves the image it points at is the complete,
// unmodified 16 MiB capture it attests to. The manifest may live anywhere
// (including a legacy in-repository backup directory) as long as it is fresh.
export async function loadVerifiedFlashBackup(
  manifestPath: string,
  load: LoadFile,
  now = new Date(),
): Promise<FlashBackupManifest> {
  if (!isAbsolute(manifestPath)) throw new Error("Full Flash backup manifest path must be absolute");
  const backup = validateFlashBackupManifest(JSON.parse(String(await load(manifestPath, "utf8"))), now);
  const loaded = await load(backup.backupPath);
  const bytes = Buffer.isBuffer(loaded) ? loaded : Buffer.from(loaded);
  if (bytes.byteLength !== FULL_STOPWATCH_FLASH_BYTES || bytes.byteLength !== backup.flashBytes) {
    throw new Error("Full Flash backup binary size does not match attested manifest");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== backup.flashSha256.toLowerCase()) {
    throw new Error("Full Flash backup SHA-256 does not match backup binary");
  }
  return backup;
}
