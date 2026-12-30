import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  buildReviewedWriteFlashArguments,
  parseEspToolMac,
  parseFirmwareFlashArguments,
  validateFlashRequest,
  validateReviewedManifest,
  verifyFirmwareBytes,
} from "./firmware-safety.ts";
import {
  defaultFlashBackupRoot,
  extractBackupManifestArgument,
  findLatestFlashBackupManifest,
  loadVerifiedFlashBackup,
  validateBackupForTarget,
} from "./flash-backup.ts";
import { idfPythonPath } from "./idf-toolchain-paths.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIRMWARE = join(ROOT, "firmware/vibecoding-stopwatch");
const MANIFEST_PATH = join(FIRMWARE, "build/reviewed/firmware-manifest.json");
const PYTHON = idfPythonPath(ROOT);

type Execute = (
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly encoding: "utf8"; readonly timeout: number; readonly maxBuffer: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface FlashReviewedDependencies {
  readonly manifestPath?: string;
  readonly backupRoot?: string;
  readonly readFile?: (path: string, encoding?: "utf8") => Promise<string | Buffer>;
  readonly listDirectory?: Parameters<typeof findLatestFlashBackupManifest>[1];
  readonly execFile?: Execute;
  readonly write?: (message: string) => void;
}

const defaultExecFile: Execute = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], options);
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
};

export function parseFlashReviewedArguments(argv: readonly string[]) {
  const { rest, backupManifestPath } = extractBackupManifestArgument(argv);
  const request = parseFirmwareFlashArguments(rest);
  if (!request.execute && backupManifestPath) throw new Error("--backup-manifest is only valid with --execute");
  return { request, backupManifestPath };
}

function asBytes(value: string | Buffer): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

export async function runFlashReviewed(argv: readonly string[], dependencies: FlashReviewedDependencies = {}): Promise<void> {
  const { request, backupManifestPath } = parseFlashReviewedArguments(argv);
  const load = dependencies.readFile ?? readFile;
  const execute = dependencies.execFile ?? defaultExecFile;
  const write = dependencies.write ?? ((message: string) => process.stdout.write(message));
  const manifestPath = dependencies.manifestPath ?? MANIFEST_PATH;
  if (!request.execute) {
    try {
      const manifest = validateReviewedManifest(JSON.parse(String(await load(manifestPath, "utf8"))));
      verifyFirmwareBytes(manifest, asBytes(await load(manifest.binaryPath)));
      write("DRY_RUN: reviewed firmware will not be written without --execute\n");
      write("TARGET bound at execution: --expected-mac must match the full Flash backup and the connected chip\n");
      write(`OFFSET 0x${manifest.appOffset.toString(16)}\nSHA256 ${manifest.binarySha256}\n`);
      write(`TEST_SCOPE ${manifest.review.testScope} BASE ${manifest.review.testBase ?? "-"}\n`);
      write(`PROFILE ${manifest.review.profile}\n`);
      write(`BLE_STATIC_ONLY DELTA ${manifest.review.bleStaticDiramDeltaBytes} DIRAM_FREE ${manifest.review.bleRuntimeDiramFreeBytes} REQUIRED ${manifest.review.bleRequiredDiramFreeBytes}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      write(`DRY_RUN: no valid reviewed candidate (${message}); run firmware:review first\n`);
    }
    return;
  }
  const manifest = validateReviewedManifest(JSON.parse(String(await load(manifestPath, "utf8"))));
  verifyFirmwareBytes(manifest, asBytes(await load(manifest.binaryPath)));

  // Reject incomplete confirmations before reading backups or opening the
  // serial device; the operator MAC stands in for the live one here.
  validateFlashRequest(request, manifest, request.expectedMac, request.expectedMac);
  const backupManifest = backupManifestPath ?? await findLatestFlashBackupManifest(
    dependencies.backupRoot ?? defaultFlashBackupRoot(), dependencies.listDirectory ?? ((path) => readdir(path, { withFileTypes: true })));
  const backup = await loadVerifiedFlashBackup(backupManifest, load);
  validateFlashRequest(request, manifest, backup.targetMac, request.expectedMac);

  // Identity is read before any write and must match both the operator MAC
  // and the device captured in the verified full-Flash backup.
  const identity = await execute(PYTHON, [
    "-m", "esptool", "--chip", "esp32s3", "--port", request.port!, "chip_id",
  ], { cwd: ROOT, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  const liveMac = parseEspToolMac(identity.stdout + identity.stderr);
  validateFlashRequest(request, manifest, backup.targetMac, liveMac);
  validateBackupForTarget(backup, liveMac);

  const writeResult = await execute(PYTHON, [...buildReviewedWriteFlashArguments(manifest, request.port!)],
    { cwd: ROOT, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  if (!/Hash of data verified\./iu.test(writeResult.stdout + writeResult.stderr)) {
    throw new Error("esptool completed without a verified data hash");
  }
  write(`FLASH_HASH_VERIFIED_AND_RESET ${manifest.binarySha256}\n`);
  write(`TEST_SCOPE ${manifest.review.testScope} BASE ${manifest.review.testBase ?? "-"}\n`);
  write("HIL_PENDING: USB was released; run the independent runtime checklist before promotion\n");
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  await runFlashReviewed(argv);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}