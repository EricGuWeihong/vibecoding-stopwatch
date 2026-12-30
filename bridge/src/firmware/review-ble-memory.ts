import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { parseIdfSizeDiram, reviewBleMemoryBudget } from "./ble-memory-budget.ts";
import { firmwareBuildDirectory, idfPythonPath } from "./idf-toolchain-paths.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const STANDARD = firmwareBuildDirectory(ROOT, "standard");
const BASELINE = firmwareBuildDirectory(ROOT, "no-ble-baseline");
const PYTHON = idfPythonPath(ROOT);
const IDF_SIZE = join(ROOT, "firmware/toolchains/esp-idf-v5.5.4/tools/idf_size.py");
const NM = join(ROOT, "firmware/toolchains/espressif-tools/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin/xtensa-esp32s3-elf-nm");
export const BLE_START_SYMBOL = "vibecoding::WatchBridgeBleTransport::start()";

/** Reads VIBECODING_BLE_RUNTIME from a build directory's CMake cache. */
export function bleRuntimeCacheValue(cache: string): "ON" | "OFF" | null {
  const match = /^VIBECODING_BLE_RUNTIME:BOOL=(ON|OFF)\r?$/mu.exec(cache);
  return match ? match[1] as "ON" | "OFF" : null;
}

export async function readBleRuntimeCacheValue(buildDirectory: string): Promise<"ON" | "OFF" | null> {
  return bleRuntimeCacheValue(await readFile(join(buildDirectory, "CMakeCache.txt"), "utf8"));
}

async function idfSize(buildDirectory: string): Promise<ReturnType<typeof parseIdfSizeDiram>> {
  const map = join(buildDirectory, "StopWatch-UserDemo.map");
  const { stdout } = await execFileAsync(PYTHON, [IDF_SIZE, "--format", "json2", "--no-color", map], {
    cwd: ROOT, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { throw new Error("IDF size did not return valid JSON"); }
  return parseIdfSizeDiram(parsed);
}

async function bleStartLinked(buildDirectory: string): Promise<boolean> {
  const elf = join(buildDirectory, "StopWatch-UserDemo.elf");
  const { stdout } = await execFileAsync(NM, ["-C", elf], {
    cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.includes(BLE_START_SYMBOL);
}

async function requireBuildConfiguration(): Promise<void> {
  if (await readBleRuntimeCacheValue(STANDARD) !== "ON") {
    throw new Error("Standard build was not configured with VIBECODING_BLE_RUNTIME=ON");
  }
  if (await readBleRuntimeCacheValue(BASELINE) !== "OFF") {
    throw new Error(`No-BLE baseline at ${BASELINE} was not configured with VIBECODING_BLE_RUNTIME=OFF`);
  }
  const [standardElf, baselineElf] = await Promise.all([
    stat(join(STANDARD, "StopWatch-UserDemo.elf")), stat(join(BASELINE, "StopWatch-UserDemo.elf")),
  ]);
  if (!standardElf.isFile() || !baselineElf.isFile()) throw new Error("BLE budget requires two complete ELF builds");
}

export async function reviewBleMemoryArtifacts(): Promise<ReturnType<typeof reviewBleMemoryBudget>> {
  await requireBuildConfiguration();
  const [baselineDiram, standardDiram, baselineBleStartLinked, standardBleStartLinked] = await Promise.all([
    idfSize(BASELINE), idfSize(STANDARD), bleStartLinked(BASELINE), bleStartLinked(STANDARD),
  ]);
  return reviewBleMemoryBudget({ baselineDiram, standardDiram, baselineBleStartLinked, standardBleStartLinked });
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.length !== 0) throw new Error("firmware:ble-budget takes no arguments");
  const review = await reviewBleMemoryArtifacts();
  const output = join(STANDARD, "analysis", "ble-memory-budget.json");
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify({ version: 2, ...review }, null, 2)}\n`, { mode: 0o600 });
  if (!review.passed) throw new Error(`BLE memory budget rejected: ${review.violations.join(", ")}`);
  process.stdout.write(`BLE_MEMORY_BUDGET_PASSED ${output}\n`);
  process.stdout.write(`DIRAM_DELTA ${review.staticDiramDeltaBytes} STANDARD_FREE ${review.standardDiramFreeBytes} REQUIRED ${review.requiredStandardFreeBytes}\n`);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "BLE memory review failed"}\n`);
    process.exitCode = 1;
  });
}
