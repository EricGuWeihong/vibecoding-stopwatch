import { reportGateFailure } from "./report-failure.ts";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { BANNED_FIRMWARE_SHA256, MINIMUM_APP_RESERVE_BYTES,
  STOPWATCH_APP_OFFSET, STOPWATCH_APP_PARTITION_BYTES } from "./firmware-safety.ts";
import { reviewBleMemoryArtifacts } from "./review-ble-memory.ts";
import {
  firmwareBuildDirectory,
  firmwareBuildInvocation,
  firmwareHostFixtureInvocation,
  firmwareTestArguments,
} from "./idf-toolchain-paths.ts";
import { validateReviewedBleHilManifest, type ReviewedBleHilManifest } from "./ble-hil-safety.ts";
import { createGitRunner, formatGateSummary, gateScopeRecord, parseGateScopeArguments, planGateScope } from "./gate-scope.ts";
import { verifyManagedComponent } from "./managed-component-integrity.ts";
import { FIXTURES } from "./run-host-fixtures.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIRMWARE = join(ROOT, "firmware/vibecoding-stopwatch");
const BUILD = firmwareBuildDirectory(ROOT, "ble-probe");
const NODE = process.execPath;
const NM = join(ROOT, "firmware/toolchains/espressif-tools/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin/xtensa-esp32s3-elf-nm");

function parseTestCount(output: string): number {
  const match = /(?:ℹ|#) tests (\d+)/u.exec(output);
  if (!match) throw new Error("Cannot verify BLE HIL automated test count");
  return Number(match[1]);
}

async function newestInputMtime(directory: string): Promise<number> {
  let newest = 0;
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name.startsWith("build")) continue;
      const full = join(path, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (/\.(?:c|cc|cpp|h|hpp)$/u.test(entry.name) ||
               ["CMakeLists.txt", "sdkconfig", "sdkconfig.defaults", "partitions.csv"].includes(entry.name)) {
        newest = Math.max(newest, (await stat(full)).mtimeMs);
      }
    }
  }
  await visit(directory);
  return newest;
}

async function countAudioInputReadCallsites(directory: string): Promise<number> {
  let count = 0;
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (/\.(?:c|cc|cpp|h|hpp)$/u.test(entry.name)) {
        count += ((await readFile(full, "utf8")).match(/\b(?:esp_codec_dev_read|i2s_channel_read)\s*\(/gu) ?? []).length;
      }
    }
  }
  await visit(directory);
  return count;
}

async function main(): Promise<void> {
  const started = performance.now();
  const timings: string[] = [];
  const timed = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    const phaseStarted = performance.now();
    try { return await run(); } finally {
      timings.push(`${label}=${((performance.now() - phaseStarted) / 1000).toFixed(1)}s`);
    }
  };
  const scopeArguments = parseGateScopeArguments(process.argv.slice(2), "firmware:review-ble-hil");
  const allTestFiles = (await readdir(join(ROOT, "bridge/test"), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `bridge/test/${entry.name}`).sort();
  const planned = await timed("plan", () => planGateScope({ root: ROOT, arguments: scopeArguments,
    testFiles: allTestFiles, fixtures: FIXTURES, git: createGitRunner(ROOT) }));
  // The macOS fixture script has no --only; a partial selection runs everything there.
  const plan = planned.allFixtures || process.platform === "win32" ? planned
    : { ...planned, fixtures: FIXTURES.map((fixture) => fixture.name), allFixtures: true };
  process.stdout.write(`SCOPE_PLAN ${plan.scope} BASE ${plan.baseSha ?? "-"} TEST_FILES ${plan.testFiles.length}/${plan.totalTestFiles} ` +
    `FIXTURES ${plan.fixtures.length}/${plan.totalFixtures}\n`);
  const managedRoot = join(FIRMWARE, "managed_components");
  const managedChecksums = (await readdir(managedRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => join(managedRoot, entry.name, "CHECKSUMS.json")).sort();
  if (managedChecksums.length === 0) throw new Error("No managed component checksum manifests found");
  let managedFiles = 0;
  await timed("managed", async () => {
    for (const checksum of managedChecksums) {
      const override = join(FIRMWARE, "patches", `${basename(dirname(checksum))}.override.json`);
      let overridePath: string | undefined;
      try { await access(override); overridePath = override; } catch { /* Unmodified upstream component. */ }
      managedFiles += await verifyManagedComponent(checksum, overridePath);
    }
  });
  let automatedTests = 0;
  if (plan.testFiles.length > 0) {
    const tests = await timed("tests", () => execFileAsync(NODE, firmwareTestArguments(plan.testFiles),
      { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
    automatedTests = parseTestCount(tests.stdout + tests.stderr);
  }
  let hostFixtures = 0;
  if (plan.fixtures.length > 0) {
    const fixtureCommand = firmwareHostFixtureInvocation(ROOT);
    const only = plan.allFixtures ? [] : ["--only", plan.fixtures.join(",")];
    const fixtures = await timed("fixtures", () => execFileAsync(fixtureCommand.executable, [...fixtureCommand.args, ...only],
      { cwd: ROOT, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }));
    const fixtureMatch = /HOST_FIXTURES=(\d+)/u.exec(fixtures.stdout);
    if (!fixtureMatch) throw new Error("Cannot verify BLE HIL host fixtures");
    hostFixtures = Number(fixtureMatch[1]);
    if (hostFixtures !== plan.fixtures.length) {
      throw new Error(`BLE HIL host fixtures ran ${hostFixtures}, expected ${plan.fixtures.length}`);
    }
  }
  if (plan.scope === "full") {
    // Only full rebuilds the stable variant; scoped reviews reuse the existing
    // stable build as the baseline of the BLE memory comparison.
    const stableBuild = firmwareBuildInvocation(ROOT, "stable");
    await timed("stableBuild", () => execFileAsync(stableBuild.executable, [...stableBuild.args],
      { cwd: stableBuild.cwd, env: stableBuild.environment,
        encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  }
  const probeBuild = firmwareBuildInvocation(ROOT, "ble-probe");
  await timed("probeBuild", () => execFileAsync(probeBuild.executable, [...probeBuild.args],
    { cwd: probeBuild.cwd, env: probeBuild.environment,
      encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  let memory: Awaited<ReturnType<typeof reviewBleMemoryArtifacts>>;
  try {
    memory = await timed("memory", () => reviewBleMemoryArtifacts());
  } catch (error) {
    if (plan.scope === "full") throw error;
    throw new Error(`BLE memory review needs an existing stable build for --scope ${plan.scope} ` +
      `(${error instanceof Error ? error.message : String(error)}); run --scope full once`);
  }
  if (!memory.passed) throw new Error(`BLE memory gate rejected: ${memory.violations.join(", ")}`);
  const binary = join(BUILD, "StopWatch-UserDemo.bin");
  const elf = join(BUILD, "StopWatch-UserDemo.elf");
  await Promise.all([access(binary), access(elf)]);
  const project = JSON.parse(await readFile(join(BUILD, "project_description.json"), "utf8")) as Record<string, unknown>;
  const flash = JSON.parse(await readFile(join(BUILD, "flasher_args.json"), "utf8")) as Record<string, unknown>;
  const app = flash.app as Record<string, unknown>;
  if (project.project_name !== "StopWatch-UserDemo" || project.target !== "esp32s3" ||
      Number.parseInt(String(app.offset), 16) !== STOPWATCH_APP_OFFSET) {
    throw new Error("BLE HIL build has an unexpected identity or app offset");
  }
  const symbols = (await execFileAsync(NM, ["-C", elf], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })).stdout;
  for (const required of [
    "vibecoding::WatchBridgeBleTransport::start()",
    "vibecoding::WatchBridgeBleTransport::requestStop()",
    "vibecoding::WatchBridgeBleTransport::exchange(",
    "vibecoding::WatchBridgeReceiver::advanceTransportLifecycle()",
    "WifiManager::Deinitialize()",
    "AppVibeCoding::buildRecording()",
    "Hal::startVoiceCapture(float)",
  ]) if (!symbols.includes(required)) throw new Error(`BLE HIL symbol is missing: ${required}`);
  if (await countAudioInputReadCallsites(join(FIRMWARE, "main")) !== 1) {
    throw new Error("BLE HIL candidate violates the single audio-input owner gate");
  }
  const bytes = await readFile(binary);
  const metadata = await stat(binary);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const reserveBytes = STOPWATCH_APP_PARTITION_BYTES - bytes.byteLength;
  if (metadata.mtimeMs < await newestInputMtime(FIRMWARE) ||
      reserveBytes < MINIMUM_APP_RESERVE_BYTES || BANNED_FIRMWARE_SHA256.has(sha)) {
    throw new Error("BLE HIL candidate is stale, oversized or permanently blocked");
  }
  const reviewed = join(BUILD, "reviewed-hil");
  await mkdir(reviewed, { recursive: true });
  const binaryPath = join(reviewed, `candidate-${sha}.bin`);
  try { await writeFile(binaryPath, bytes, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST") ||
        !Buffer.from(await readFile(binaryPath)).equals(bytes)) throw error;
  }
  await chmod(binaryPath, 0o400);
  const created = new Date();
  const manifest: ReviewedBleHilManifest = {
    version: 2, status: "passed", profile: "experimental-ble-hil",
    createdAt: created.toISOString(), expiresAt: new Date(created.getTime() + 2 * 60 * 60 * 1000).toISOString(),
    appOffset: STOPWATCH_APP_OFFSET,
    appPartitionBytes: STOPWATCH_APP_PARTITION_BYTES, binaryPath,
    binaryBytes: bytes.byteLength, binarySha256: sha, automatedTests, hostFixtures, reserveBytes,
    ...gateScopeRecord(plan),
  };
  // The flash tool re-validates this; failing here keeps an inconsistent record off disk.
  validateReviewedBleHilManifest(manifest, created);
  const path = join(reviewed, "firmware-manifest.json");
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`BLE_HIL_REVIEW_PASSED ${path}\nSHA256 ${sha}\nTESTS ${automatedTests} FIXTURES ${hostFixtures} RESERVE ${reserveBytes}\nMANAGED_COMPONENTS ${managedChecksums.length} FILES ${managedFiles}\n`);
  process.stdout.write(formatGateSummary(plan, automatedTests, hostFixtures));
  process.stdout.write(`TIMING ${timings.join(" ")} total=${((performance.now() - started) / 1000).toFixed(1)}s\n`);
}

main().catch((error) => {
  reportGateFailure(error);
  process.exitCode = 1;
});
