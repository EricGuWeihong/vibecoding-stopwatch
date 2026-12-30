import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  REVIEWED_FIRMWARE_PROFILE,
  REVIEWED_MANIFEST_MAX_AGE_MS,
  REVIEWED_MANIFEST_VERSION,
  STOPWATCH_APP_PARTITION_BYTES,
  reviewFirmwareCandidate,
  type FirmwareCandidateFacts,
  type ReviewedFirmwareManifest,
  validateReviewedManifest,
} from "./firmware-safety.ts";
import { createGitRunner, formatGateSummary, gateScopeRecord, parseGateScopeArguments, planGateScope } from "./gate-scope.ts";
import { FIXTURES } from "./run-host-fixtures.ts";
import { BLE_START_SYMBOL, readBleRuntimeCacheValue, reviewBleMemoryArtifacts } from "./review-ble-memory.ts";
import {
  firmwareBuildDirectory,
  firmwareBuildInvocation,
  firmwareHostFixtureInvocation,
  firmwareTestArguments,
  idfPythonPath,
} from "./idf-toolchain-paths.ts";
import { verifyManagedComponent } from "./managed-component-integrity.ts";
import { reportGateFailure } from "./report-failure.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIRMWARE = join(ROOT, "firmware/vibecoding-stopwatch");
const BUILD = firmwareBuildDirectory(ROOT, "standard");
const BINARY = join(BUILD, "StopWatch-UserDemo.bin");
const ELF = join(BUILD, "StopWatch-UserDemo.elf");
const NODE = process.execPath;
const IDF_PYTHON = idfPythonPath(ROOT);

async function newestInputMtime(directory: string): Promise<number> {
  let newest = 0;
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name === "build" || entry.name === "components" || entry.name === "managed_components") continue;
      const full = join(path, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (/\.(?:c|cc|cpp|h|hpp)$/u.test(entry.name) || entry.name === "CMakeLists.txt") {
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
        const source = await readFile(full, "utf8");
        count += (source.match(/\b(?:esp_codec_dev_read|i2s_channel_read)\s*\(/gu) ?? []).length;
      }
    }
  }
  await visit(directory);
  return count;
}

function parseTestCount(output: string): number {
  const match = /(?:ℹ|#) tests (\d+)/u.exec(output);
  if (!match) throw new Error("Cannot verify automated test count");
  return Number(match[1]);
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
  const scopeArguments = parseGateScopeArguments(process.argv.slice(2), "firmware:review");
  // Use an explicit sorted list: execFile intentionally does not invoke a
  // shell, so wildcard expansion and command injection are both absent.
  const allTestFiles = (await readdir(join(ROOT, "bridge/test")))
    .filter((name) => name.endsWith(".test.ts")).sort().map((name) => `bridge/test/${name}`);
  const planned = await timed("plan", () => planGateScope({ root: ROOT, arguments: scopeArguments,
    testFiles: allTestFiles, fixtures: FIXTURES, git: createGitRunner(ROOT) }));
  // The macOS fixture script has no --only; a partial selection runs everything there.
  const plan = planned.allFixtures || process.platform === "win32" ? planned
    : { ...planned, fixtures: FIXTURES.map((fixture) => fixture.name), allFixtures: true };
  console.log(`SCOPE_PLAN ${plan.scope} BASE ${plan.baseSha ?? "-"} TEST_FILES ${plan.testFiles.length}/${plan.totalTestFiles} ` +
    `FIXTURES ${plan.fixtures.length}/${plan.totalFixtures}`);
  const managedRoot = join(FIRMWARE, "managed_components");
  const managedChecksums = (await readdir(managedRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => join(managedRoot, entry.name, "CHECKSUMS.json"));
  if (managedChecksums.length === 0) throw new Error("No managed component checksum manifests found");
  let managedFiles = 0;
  await timed("managed", async () => {
    for (const checksum of managedChecksums.sort()) {
      const component = basename(dirname(checksum));
      const override = join(FIRMWARE, "patches", `${component}.override.json`);
      let overridePath: string | undefined;
      try { await access(override); overridePath = override; } catch { /* Unmodified upstream component. */ }
      managedFiles += await verifyManagedComponent(checksum, overridePath);
    }
  });
  await timed("bootLogScript", () => execFileAsync(IDF_PYTHON, [join(FIRMWARE, "scripts/test_capture_boot_log.py")], {
    cwd: ROOT, encoding: "utf8", maxBuffer: 1024 * 1024,
  }));
  let automatedTests = 0;
  if (plan.testFiles.length > 0) {
    const explicitTests = await timed("tests", () => execFileAsync(NODE, firmwareTestArguments(plan.testFiles), {
      cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    }));
    automatedTests = parseTestCount(explicitTests.stdout + explicitTests.stderr);
  }

  let hostFixtures = 0;
  if (plan.fixtures.length > 0) {
    const fixtureCommand = firmwareHostFixtureInvocation(ROOT);
    const only = plan.allFixtures ? [] : ["--only", plan.fixtures.join(",")];
    const fixtures = await timed("fixtures", () => execFileAsync(fixtureCommand.executable, [...fixtureCommand.args, ...only], {
      cwd: ROOT, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
    }));
    const fixtureMatch = /HOST_FIXTURES=(\d+)/u.exec(fixtures.stdout);
    if (!fixtureMatch) throw new Error("Cannot verify host fixture count");
    hostFixtures = Number(fixtureMatch[1]);
    if (hostFixtures !== plan.fixtures.length) {
      throw new Error(`Host fixtures ran ${hostFixtures}, expected ${plan.fixtures.length}`);
    }
  }

  // The standard build is the only flashable firmware and always links BLE.
  const standardBuild = firmwareBuildInvocation(ROOT, "standard");
  await timed("standardBuild", () => execFileAsync(standardBuild.executable, [...standardBuild.args], {
    cwd: standardBuild.cwd, env: standardBuild.environment,
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  }));
  if (plan.scope === "full") {
    // Only full rebuilds the no-BLE developer baseline; scoped reviews compare
    // against the existing one for the static DIRAM cost of BLE. The baseline
    // is measured, never reviewed for flashing.
    const baselineBuild = firmwareBuildInvocation(ROOT, "no-ble-baseline");
    await timed("baselineBuild", () => execFileAsync(baselineBuild.executable, [...baselineBuild.args], {
      cwd: baselineBuild.cwd, env: baselineBuild.environment,
      encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    }));
  }
  let bleMemory: Awaited<ReturnType<typeof reviewBleMemoryArtifacts>>;
  try {
    bleMemory = await timed("memory", () => reviewBleMemoryArtifacts());
  } catch (error) {
    if (plan.scope === "full") throw error;
    throw new Error(`BLE memory review needs an existing no-BLE baseline build for --scope ${plan.scope} ` +
      `(${error instanceof Error ? error.message : String(error)}); run --scope full once first`);
  }
  if (!bleMemory.passed) throw new Error(`BLE memory budget rejected: ${bleMemory.violations.join(", ")}`);
  await Promise.all([access(BINARY), access(ELF)]);
  const project = JSON.parse(await readFile(join(BUILD, "project_description.json"), "utf8")) as Record<string, unknown>;
  const flash = JSON.parse(await readFile(join(BUILD, "flasher_args.json"), "utf8")) as Record<string, unknown>;
  const app = flash.app as Record<string, unknown>;
  const nmPath = join(ROOT, "firmware/toolchains/espressif-tools/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin/xtensa-esp32s3-elf-nm");
  const symbols = await execFileAsync(nmPath, ["-C", ELF], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const requiredVoiceSymbols = [
    "AppVibeCoding::buildRecording()",
    "AppVibeCoding::buildReview()",
    "AppVibeCoding::updateRecording()",
    "AppVibeCoding::updateVoiceReview()",
    "Hal::startVoiceCapture(float)",
    "view::FftView::init(_lv_obj_t*)",
  ];
  const missingVoiceSymbols = requiredVoiceSymbols.filter((symbol) => !symbols.stdout.includes(symbol));
  if (missingVoiceSymbols.length > 0) {
    throw new Error(`Voice UI/runtime symbols are missing: ${missingVoiceSymbols.join(", ")}`);
  }
  // The whole BLE lifecycle, not only start(): stop, exchange, the switch
  // state machine and the Wi-Fi teardown it depends on.
  const requiredBleSymbols = [
    BLE_START_SYMBOL,
    "vibecoding::WatchBridgeBleTransport::requestStop()",
    "vibecoding::WatchBridgeBleTransport::exchange(",
    "vibecoding::WatchBridgeReceiver::advanceTransportLifecycle()",
    "WifiManager::Deinitialize()",
  ];
  const missingBleSymbols = requiredBleSymbols.filter((symbol) => !symbols.stdout.includes(symbol));
  if (missingBleSymbols.length > 0) {
    throw new Error(`BLE runtime symbols are missing: ${missingBleSymbols.join(", ")}`);
  }
  const bytes = await readFile(BINARY);
  const binaryStat = await stat(BINARY);
  const facts: FirmwareCandidateFacts = {
    projectName: String(project.project_name), target: String(project.target),
    appOffset: Number.parseInt(String(app.offset), 16), appPartitionBytes: STOPWATCH_APP_PARTITION_BYTES,
    binaryBytes: bytes.byteLength, binarySha256: createHash("sha256").update(bytes).digest("hex"),
    binaryMtimeMs: binaryStat.mtimeMs,
    newestSourceMtimeMs: Math.max(
      await newestInputMtime(join(FIRMWARE, "main")),
      (await stat(join(FIRMWARE, "sdkconfig"))).mtimeMs,
      (await stat(join(FIRMWARE, "sdkconfig.defaults"))).mtimeMs,
      (await stat(join(FIRMWARE, "partitions.csv"))).mtimeMs,
    ),
    bleRuntimeConfigured: await readBleRuntimeCacheValue(BUILD) === "ON",
    bleStartLinked: symbols.stdout.includes(BLE_START_SYMBOL),
    bleMemoryTelemetryLinked: symbols.stdout.includes("vibecoding::logBleMemoryCheckpoint("),
    audioInputReadCallsites: await countAudioInputReadCallsites(join(FIRMWARE, "main")),
    automatedTests, automatedTestsPassed: true, hostFixtures, hostFixturesPassed: true, buildPassed: true,
    testScope: plan.scope,
  };
  const review = reviewFirmwareCandidate(facts);
  if (!review.passed) throw new Error(`Firmware candidate rejected: ${review.violations.join(", ")}`);
  const created = new Date();
  const outputDirectory = join(BUILD, "reviewed");
  await mkdir(outputDirectory, { recursive: true });
  const reviewedBinary = join(outputDirectory, `candidate-${facts.binarySha256}.bin`);
  try {
    await writeFile(reviewedBinary, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    const existing = await readFile(reviewedBinary);
    const existingSha = createHash("sha256").update(existing).digest("hex");
    if (existing.byteLength !== bytes.byteLength || existingSha !== facts.binarySha256) {
      throw new Error("Immutable reviewed firmware path contains different bytes");
    }
  }
  await chmod(reviewedBinary, 0o400);
  const manifest: ReviewedFirmwareManifest = {
    version: REVIEWED_MANIFEST_VERSION, status: "passed", createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + REVIEWED_MANIFEST_MAX_AGE_MS).toISOString(),
    appOffset: facts.appOffset,
    appPartitionBytes: facts.appPartitionBytes, binaryPath: reviewedBinary,
    binaryBytes: facts.binaryBytes, binarySha256: facts.binarySha256,
    review: {
      profile: REVIEWED_FIRMWARE_PROFILE, automatedTests, hostFixtures, reserveBytes: review.reserveBytes,
      bleStaticDiramDeltaBytes: bleMemory.staticDiramDeltaBytes,
      bleRuntimeDiramFreeBytes: bleMemory.standardDiramFreeBytes,
      bleRequiredDiramFreeBytes: bleMemory.requiredStandardFreeBytes,
      ...gateScopeRecord(plan),
    },
  };
  // The flash tool re-validates this; failing here keeps an inconsistent record off disk.
  validateReviewedManifest(manifest, created);
  const output = join(outputDirectory, "firmware-manifest.json");
  await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(`REVIEW_PASSED ${output}`);
  console.log(`SHA256 ${manifest.binarySha256}`);
  console.log(`TESTS ${automatedTests} FIXTURES ${hostFixtures} RESERVE ${review.reserveBytes}`);
  console.log(`PROFILE ${manifest.review.profile}`);
  console.log(`BLE_STATIC_DELTA ${bleMemory.staticDiramDeltaBytes} DIRAM_FREE ${bleMemory.standardDiramFreeBytes} REQUIRED ${bleMemory.requiredStandardFreeBytes}`);
  console.log("BLE_RUNTIME_GATE_PENDING: capture \"BLE runtime gate: ready largest=X required=Y\" on a real watch; do not release if X - Y < 8192");
  console.log(`MANAGED_COMPONENTS ${managedChecksums.length} FILES ${managedFiles}`);
  process.stdout.write(formatGateSummary(plan, automatedTests, hostFixtures));
  console.log(`TIMING ${timings.join(" ")} total=${((performance.now() - started) / 1000).toFixed(1)}s`);
}

main().catch((error: unknown) => {
  reportGateFailure(error);
  process.exitCode = 1;
});
