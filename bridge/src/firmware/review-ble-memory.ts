import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { parseIdfSizeDiram, reviewBleMemoryBudget } from "./ble-memory-budget.ts";
import { firmwareBuildDirectory, idfPythonPath } from "./idf-toolchain-paths.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIRMWARE = join(ROOT, "firmware/vibecoding-stopwatch");
const STABLE = firmwareBuildDirectory(ROOT, "stable");
const PROBE = firmwareBuildDirectory(ROOT, "ble-probe");
const PYTHON = idfPythonPath(ROOT);
const IDF_SIZE = join(ROOT, "firmware/toolchains/esp-idf-v5.5.4/tools/idf_size.py");
const NM = join(ROOT, "firmware/toolchains/espressif-tools/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin/xtensa-esp32s3-elf-nm");
const BLE_START_SYMBOL = "vibecoding::WatchBridgeBleTransport::start()";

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

async function requireProbeConfiguration(): Promise<void> {
  const cache = await readFile(join(PROBE, "CMakeCache.txt"), "utf8");
  if (!/^VIBECODING_BLE_LINK_PROBE:BOOL=ON$/mu.test(cache)) {
    throw new Error("BLE probe build was not configured with VIBECODING_BLE_LINK_PROBE=ON");
  }
  const [stableElf, probeElf] = await Promise.all([
    stat(join(STABLE, "StopWatch-UserDemo.elf")), stat(join(PROBE, "StopWatch-UserDemo.elf")),
  ]);
  if (!stableElf.isFile() || !probeElf.isFile()) throw new Error("BLE budget requires two complete ELF builds");
}

export async function reviewBleMemoryArtifacts(): Promise<ReturnType<typeof reviewBleMemoryBudget>> {
  await requireProbeConfiguration();
  const [stableDiram, probeDiram, stableBleStartLinked, probeBleStartLinked] = await Promise.all([
    idfSize(STABLE), idfSize(PROBE), bleStartLinked(STABLE), bleStartLinked(PROBE),
  ]);
  return reviewBleMemoryBudget({ stableDiram, probeDiram, stableBleStartLinked, probeBleStartLinked });
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.length !== 0) throw new Error("firmware:ble-budget takes no arguments");
  const review = await reviewBleMemoryArtifacts();
  const output = join(STABLE, "analysis", "ble-memory-budget.json");
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify({ version: 1, ...review }, null, 2)}\n`, { mode: 0o600 });
  if (!review.passed) throw new Error(`BLE memory budget rejected: ${review.violations.join(", ")}`);
  process.stdout.write(`BLE_MEMORY_BUDGET_PASSED ${output}\n`);
  process.stdout.write(`DIRAM_DELTA ${review.staticDiramDeltaBytes} PROBE_FREE ${review.staticDiramFreeAfterProbeBytes} REQUIRED ${review.requiredProbeFreeBytes}\n`);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "BLE memory review failed"}\n`);
    process.exitCode = 1;
  });
}
