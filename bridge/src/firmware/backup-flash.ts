import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { atomicPrivateWrite } from "../runtime/device-registry.ts";
import { hardenPrivateFile, readPrivateFile } from "../runtime/secure-file.ts";
import { FLASH_BACKUP_MANIFEST_NAME, FULL_STOPWATCH_FLASH_BYTES, defaultFlashBackupRoot } from "./flash-backup.ts";
import { parseEspToolMac } from "./firmware-safety.ts";
import { idfPythonPath } from "./idf-toolchain-paths.ts";
import { reportGateFailure } from "./report-failure.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PYTHON = idfPythonPath(ROOT);

interface BackupOptions {
  readonly port: string;
  readonly baud: 115200 | 230400 | 460800;
  readonly backupDirectory?: string;
}

type Execute = (
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly encoding: "utf8"; readonly timeout: number; readonly maxBuffer: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface BackupFlashDependencies {
  readonly now?: () => Date;
  readonly backupRoot?: () => string;
  readonly mkdir?: typeof mkdir;
  readonly writeFile?: typeof writeFile;
  readonly hardenPrivateFile?: (path: string) => Promise<void>;
  readonly unlink?: typeof unlink;
  readonly readPrivateFile?: (path: string, maximumBytes: number) => Promise<Buffer>;
  readonly execFile?: Execute;
  readonly writeManifest?: (path: string, contents: string) => Promise<void>;
  readonly write?: (message: string) => void;
  readonly chunkBytes?: number;
}

const defaultExecFile: Execute = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], options);
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
};

export function parseBackupFlashArguments(argv: readonly string[]): BackupOptions {
  const usage = "Usage: firmware:backup --port COMn [--baud 115200|230400|460800] [--backup-dir <absolute path>]";
  if (argv.length < 2 || argv.length > 6 || argv.length % 2 !== 0) {
    throw new Error(usage);
  }
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag !== "--port" && flag !== "--baud" && flag !== "--backup-dir") || !value || values.has(flag)) {
      throw new Error(usage);
    }
    values.set(flag, value);
  }
  const backupDirectory = values.get("--backup-dir");
  if (backupDirectory !== undefined && !isAbsolute(backupDirectory)) {
    throw new Error("--backup-dir must be an absolute path");
  }
  const port = values.get("--port") ?? "";
  if (!/^(?:COM[1-9][0-9]*|\/dev\/cu\.[^/]+)$/iu.test(port)) {
    throw new Error(usage);
  }
  const baudText = values.get("--baud") ?? "460800";
  if (baudText !== "115200" && baudText !== "230400" && baudText !== "460800") {
    throw new Error("Backup baud must be 115200, 230400, or 460800");
  }
  return {
    port,
    baud: Number(baudText) as BackupOptions["baud"],
    ...(backupDirectory === undefined ? {} : { backupDirectory }),
  };
}

function backupDirectory(root: string, now = new Date()): string {
  return join(root, now.toISOString().replace(/[:.]/gu, "-"));
}

export async function runFlashBackup(argv: readonly string[], dependencies: BackupFlashDependencies = {}): Promise<void> {
  const { port, baud, backupDirectory: backupRoot } = parseBackupFlashArguments(argv);
  const timestamp = (dependencies.now ?? (() => new Date()))();
  const directory = backupDirectory(backupRoot ?? (dependencies.backupRoot ?? (() => defaultFlashBackupRoot()))(), timestamp);
  const binaryPath = join(directory, "watch-full-16mb.bin");
  const manifestPath = join(directory, FLASH_BACKUP_MANIFEST_NAME);
  const privacyProbePath = join(directory, ".privacy-probe");
  const createDirectory = dependencies.mkdir ?? mkdir;
  const createFile = dependencies.writeFile ?? writeFile;
  const hardenFile = dependencies.hardenPrivateFile ?? hardenPrivateFile;
  const removeFile = dependencies.unlink ?? unlink;
  const assertPrivate = dependencies.readPrivateFile ?? readPrivateFile;
  const execute = dependencies.execFile ?? defaultExecFile;
  const writeManifest = dependencies.writeManifest ?? atomicPrivateWrite;
  const write = dependencies.write ?? ((message: string) => process.stdout.write(message));
  const chunkBytes = dependencies.chunkBytes ?? 0x100000;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || FULL_STOPWATCH_FLASH_BYTES % chunkBytes !== 0) {
    throw new Error("Flash backup chunk size must evenly divide 16 MiB");
  }
  const baseArguments = ["-m", "esptool", "--chip", "esp32s3", "--port", port];

  await createDirectory(directory, { recursive: true, mode: 0o700 });
  try {
    await createFile(privacyProbePath, "private backup ACL probe\n", { mode: 0o600, flag: "wx" });
    await hardenFile(privacyProbePath);
    await assertPrivate(privacyProbePath, 128);
  } finally {
    await removeFile(privacyProbePath);
  }

  const identity = await execute(PYTHON, [...baseArguments, "chip_id"],
    { cwd: ROOT, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  const mac = parseEspToolMac(identity.stdout + identity.stderr);
  const readTimeoutMs = baud <= 230400 ? 1_800_000 : 600_000;
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < FULL_STOPWATCH_FLASH_BYTES; offset += chunkBytes) {
    const chunkPath = `${binaryPath}.part-${offset.toString(16).padStart(8, "0")}`;
    let chunk: Buffer | undefined;
    try {
      for (let attempt = 1; attempt <= 3; ++attempt) {
        try {
          await createFile(chunkPath, Buffer.alloc(0), { mode: 0o600, flag: "wx" });
          await hardenFile(chunkPath);
          await execute(PYTHON, [...baseArguments, "--baud", String(baud), "read_flash",
            `0x${offset.toString(16)}`, `0x${chunkBytes.toString(16)}`, chunkPath],
          { cwd: ROOT, encoding: "utf8", timeout: readTimeoutMs, maxBuffer: 16 * 1024 * 1024 });
          chunk = await assertPrivate(chunkPath, chunkBytes);
          if (chunk.byteLength !== chunkBytes) throw new Error("Flash backup chunk size mismatch");
          break;
        } catch (error) {
          try { await removeFile(chunkPath); } catch { /* Retry from a clean chunk path. */ }
          if (attempt === 3) throw error;
          write(`BACKUP_CHUNK_RETRY OFFSET 0x${offset.toString(16)} ATTEMPT ${attempt + 1}\n`);
        }
      }
    } finally {
      try { await removeFile(chunkPath); } catch { /* A failed read may not create a file. */ }
    }
    if (!chunk) throw new Error("Flash backup chunk was not captured");
    chunks.push(chunk);
    write(`BACKUP_PROGRESS ${offset + chunkBytes}/${FULL_STOPWATCH_FLASH_BYTES}\n`);
  }
  await createFile(binaryPath, Buffer.concat(chunks), { mode: 0o600, flag: "wx" });
  await hardenFile(binaryPath);
  const bytes = await assertPrivate(binaryPath, FULL_STOPWATCH_FLASH_BYTES);
  if (bytes.byteLength !== FULL_STOPWATCH_FLASH_BYTES) throw new Error("Full Flash backup size mismatch");
  const flashSha256 = createHash("sha256").update(bytes).digest("hex");
  const version = await execute(PYTHON, ["-m", "esptool", "version"],
    { cwd: ROOT, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  const toolVersion = (version.stdout + version.stderr).trim();
  await writeManifest(manifestPath, `${JSON.stringify({
    version: 1,
    createdAt: timestamp.toISOString(),
    targetMac: mac,
    flashBytes: bytes.byteLength,
    flashSha256,
    backupPath: binaryPath,
    toolVersion,
  }, null, 2)}\n`);
  await assertPrivate(manifestPath, 64 * 1024);
  write(`BACKUP_MANIFEST ${manifestPath}\nTARGET ${mac}\nBYTES ${bytes.byteLength}\nSHA256 ${flashSha256}\n`);
  write("PRIVATE: this image contains the plaintext NVS partition (pairing keys, Wi-Fi credentials); never share or commit it\n");
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  await runFlashBackup(argv);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    reportGateFailure(error);
    process.exitCode = 1;
  });
}
