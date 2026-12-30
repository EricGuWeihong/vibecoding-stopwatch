import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { parseBleHilFlashArguments, validateReviewedBleHilManifest } from "./ble-hil-safety.ts";
import {
  defaultFlashBackupRoot,
  extractBackupManifestArgument,
  findLatestFlashBackupManifest,
  loadVerifiedFlashBackup,
  validateBackupForTarget,
} from "./flash-backup.ts";
import { buildReviewedWriteFlashArguments, parseEspToolMac, validateFlashRequest,
  verifyFirmwareBytes } from "./firmware-safety.ts";
import { firmwareBuildDirectory, idfPythonPath } from "./idf-toolchain-paths.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MANIFEST = join(firmwareBuildDirectory(ROOT, "ble-probe"), "reviewed-hil", "firmware-manifest.json");
const PYTHON = idfPythonPath(ROOT);

type Execute = (
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly encoding: "utf8"; readonly timeout: number; readonly maxBuffer: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface FlashBleHilDependencies {
  readonly manifestPath?: string;
  readonly backupRoot?: string;
  readonly readFile?: (path: string, encoding?: "utf8") => Promise<string | Buffer>;
  readonly listDirectory?: Parameters<typeof findLatestFlashBackupManifest>[1];
  readonly execFile?: Execute;
  readonly write?: (message: string) => void;
}

interface FlashBleHilOptions {
  readonly backupManifestPath?: string;
  readonly request: ReturnType<typeof parseBleHilFlashArguments>;
}

const defaultExecFile: Execute = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], options);
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
};

export function parseFlashBleHilArguments(argv: readonly string[]): FlashBleHilOptions {
  const { rest, backupManifestPath } = extractBackupManifestArgument(argv);
  const request = parseBleHilFlashArguments(rest);
  if (!request.execute && backupManifestPath) throw new Error("--backup-manifest is only valid with --execute");
  return { request, backupManifestPath };
}

function asBytes(value: string | Buffer): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

export async function runFlashBleHil(argv: readonly string[], dependencies: FlashBleHilDependencies = {}): Promise<void> {
  const { request, backupManifestPath } = parseFlashBleHilArguments(argv);
  const load = dependencies.readFile ?? readFile;
  const execute = dependencies.execFile ?? defaultExecFile;
  const write = dependencies.write ?? ((message: string) => process.stdout.write(message));
  const manifest = validateReviewedBleHilManifest(JSON.parse(String(await load(dependencies.manifestPath ?? MANIFEST, "utf8"))));
  const bytes = asBytes(await load(manifest.binaryPath));
  verifyFirmwareBytes(manifest, bytes);
  const scope = `TEST_SCOPE ${manifest.testScope} BASE ${manifest.testBase ?? "-"}\n`;
  if (!request.execute) {
    write(`DRY_RUN EXPERIMENTAL_BLE_HIL\nTARGET bound at execution: --expected-mac must match the full Flash backup and the connected chip\nOFFSET 0x${manifest.appOffset.toString(16)}\nSHA256 ${manifest.binarySha256}\n${scope}`);
    return;
  }
  // Reject a missing or malformed operator MAC before touching backups or USB.
  validateFlashRequest(request, manifest, request.expectedMac, request.expectedMac);
  const backupManifest = backupManifestPath ?? await findLatestFlashBackupManifest(
    dependencies.backupRoot ?? defaultFlashBackupRoot(), dependencies.listDirectory ?? ((path) => readdir(path, { withFileTypes: true })));
  const backup = await loadVerifiedFlashBackup(backupManifest, load);
  validateFlashRequest(request, manifest, backup.targetMac, request.expectedMac);
  const identity = await execute(PYTHON, ["-m", "esptool", "--chip", "esp32s3", "--port", request.port!, "chip_id"],
    { cwd: ROOT, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  const liveMac = parseEspToolMac(identity.stdout + identity.stderr);
  validateFlashRequest(request, manifest, backup.targetMac, liveMac);
  validateBackupForTarget(backup, liveMac);
  const writeResult = await execute(PYTHON, [...buildReviewedWriteFlashArguments(manifest, request.port!)],
    { cwd: ROOT, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  if (!/Hash of data verified\./iu.test(writeResult.stdout + writeResult.stderr)) throw new Error("BLE HIL flash hash was not verified");
  write(`BLE_HIL_FLASH_HASH_VERIFIED_AND_RESET ${manifest.binarySha256}\n${scope}HIL_REQUIRED: do not promote this experimental image without the BLE checklist.\n`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  await runFlashBleHil(argv);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "BLE HIL flash failed"}\n`);
    process.exitCode = 1;
  });
}