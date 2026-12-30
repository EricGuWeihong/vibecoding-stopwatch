import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { HostFixtureDescriptor } from "./gate-scope.ts";
import {
  applyPortableWindowsSdk,
  parseWindowsEnvironmentBlock,
  requireOfficialWindowsSdk,
} from "./windows-host-toolchain.ts";

const execFileAsync = promisify(execFile);
const THIS_FILE = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(THIS_FILE), "../../..");
const FIRMWARE = join(ROOT, "firmware", "vibecoding-stopwatch");

type HostFixture = HostFixtureDescriptor;

// The crypto interoperability fixtures compile the firmware's protocol code
// against the real mbedTLS from the locked ESP-IDF tree (host configuration in
// tests/mbedtls_host) and check it against vectors produced by the Bridge.
const MBEDTLS_HOST_INCLUDES = ["tests/mbedtls_host", "$IDF/components/mbedtls/mbedtls/include"] as const;
const MBEDTLS_HOST_SOURCES = ["aes", "gcm", "cipher", "cipher_wrap", "sha256", "md", "base64", "bignum",
  "bignum_core", "constant_time", "ecp", "ecp_curves", "ecdh", "platform_util",
].map((module) => `$IDF/components/mbedtls/mbedtls/library/${module}.c`);

export const FIXTURES: readonly HostFixture[] = [
  { name: "config-test", includes: ["build/config", "$IDF/components/esp_common/include"],
    sources: ["tests/watch_bridge_config_test.cpp", "main/apps/app_vibe_coding/watch_bridge_config.cpp"] },
  { name: "base64-test", sources: ["tests/watch_base64_test.cpp"] },
  { name: "state-test", includes: ["components/ArduinoJson/src"],
    sources: ["tests/watch_bridge_state_test.cpp", "main/apps/app_vibe_coding/watch_bridge_state.cpp"] },
  { name: "canonical-test", includes: ["components/ArduinoJson/src"],
    sources: ["tests/watch_bridge_canonical_test.cpp", "main/apps/app_vibe_coding/watch_bridge_canonical.cpp"] },
  { name: "ble-gate-test",
    sources: ["tests/watch_bridge_ble_gate_test.cpp", "main/apps/app_vibe_coding/watch_bridge_ble_gate.cpp"] },
  { name: "transport-lifecycle-test", sources: ["tests/watch_bridge_transport_lifecycle_test.cpp",
    "main/apps/app_vibe_coding/watch_bridge_transport_lifecycle.cpp"] },
  { name: "transport-policy-test", sources: ["tests/watch_bridge_transport_policy_test.cpp",
    "main/apps/app_vibe_coding/watch_bridge_transport_policy.cpp"] },
  { name: "voice-resampler-test", sources: ["tests/watch_voice_resampler_test.cpp",
    "main/hal/audio_voice_resampler.cpp", "main/hal/audio_capture_pipeline.cpp"] },
  { name: "voice-opus-packets-test", sources: ["tests/watch_voice_opus_packets_test.cpp"] },
  { name: "vibe-home-route-test", sources: ["tests/watch_vibe_home_route_test.cpp"] },
  { name: "voice-ui-state-test", sources: ["tests/watch_voice_ui_state_test.cpp"] },
  { name: "voice-transfer-state-test", sources: ["tests/watch_voice_transfer_state_test.cpp"] },
  { name: "bridge-fragment-test", sources: ["tests/watch_bridge_fragment_test.cpp",
    "main/apps/app_vibe_coding/watch_bridge_fragment.cpp"] },
  { name: "capture-staging-test", sources: ["tests/watch_capture_staging_test.cpp",
    "main/hal/audio_capture_pipeline.cpp", "main/hal/audio_voice_resampler.cpp"] },
  { name: "capture-finish-test", sources: ["tests/watch_capture_finish_test.cpp",
    "main/hal/audio_capture_pipeline.cpp", "main/hal/audio_voice_resampler.cpp"] },
  { name: "voice-error-text-test", sources: ["tests/watch_voice_error_text_test.cpp"] },
  { name: "cjk-wrap-test", sources: ["tests/watch_cjk_wrap_test.cpp"] },
  { name: "quota-daily-test", includes: ["components/ArduinoJson/src"],
    sources: ["tests/watch_quota_daily_test.cpp", "main/apps/app_vibe_coding/watch_bridge_state.cpp"] },
  { name: "command-payload-test", includes: ["components/ArduinoJson/src"],
    sources: ["tests/watch_bridge_command_payload_test.cpp", "main/apps/app_vibe_coding/watch_bridge_command_payload.cpp",
      "main/apps/app_vibe_coding/watch_bridge_canonical.cpp", "main/apps/app_vibe_coding/watch_bridge_state.cpp"] },
  { name: "attention-policy-test", sources: ["tests/watch_attention_policy_test.cpp",
    "main/apps/app_vibe_coding/watch_bridge_state.cpp"], includes: ["components/ArduinoJson/src"] },
  { name: "profiles-v4-nvs-test", includes: ["tests/nvs_fixture/include"], includesBeforeMain: true,
    sources: ["tests/watch_bridge_profiles_v4_nvs_test.cpp", "main/apps/app_vibe_coding/watch_bridge_config.cpp",
      "main/apps/app_vibe_coding/watch_bridge_config_nvs.cpp"] },
  { name: "session-crypto-test", includes: [...MBEDTLS_HOST_INCLUDES],
    sources: ["tests/watch_bridge_session_crypto_test.cpp", "main/apps/app_vibe_coding/watch_bridge_kdf.cpp",
      "main/apps/app_vibe_coding/watch_bridge_ble_session.cpp", ...MBEDTLS_HOST_SOURCES] },
  { name: "ble-record-test", includes: [...MBEDTLS_HOST_INCLUDES],
    sources: ["tests/watch_bridge_ble_record_test.cpp", "main/apps/app_vibe_coding/watch_bridge_ble_record.cpp",
      ...MBEDTLS_HOST_SOURCES] },
  { name: "envelope-session-test",
    includes: ["build/config", "$IDF/components/esp_common/include", "components/ArduinoJson/src",
      ...MBEDTLS_HOST_INCLUDES],
    sources: ["tests/watch_bridge_envelope_session_test.cpp", "main/apps/app_vibe_coding/watch_bridge_envelope.cpp",
      "main/apps/app_vibe_coding/watch_bridge_command_payload.cpp",
      "main/apps/app_vibe_coding/watch_bridge_canonical.cpp", "main/apps/app_vibe_coding/watch_bridge_state.cpp",
      "main/apps/app_vibe_coding/watch_bridge_config.cpp", "main/apps/app_vibe_coding/watch_bridge_kdf.cpp",
      ...MBEDTLS_HOST_SOURCES] },
];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveVsDevCmd(): Promise<string> {
  const candidates = [
    process.env.VIBECODING_VSDEVCMD,
    process.env["ProgramFiles(x86)"]
      ? join(process.env["ProgramFiles(x86)"]!, "Microsoft Visual Studio", "2022", "BuildTools",
        "Common7", "Tools", "VsDevCmd.bat")
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new Error("Microsoft Visual Studio 2022 Build Tools with Desktop C++ tools is required");
}

async function loadMsvcEnvironment(): Promise<NodeJS.ProcessEnv> {
  const vsDevCmd = await resolveVsDevCmd();
  const command = "call VsDevCmd.bat -no_logo -arch=x64 -host_arch=x64 >nul && set";
  const { stdout } = await execFileAsync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command], {
    cwd: dirname(vsDevCmd),
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  let loaded = { ...process.env, ...parseWindowsEnvironmentBlock(stdout) };
  loaded.PATH = loaded.Path ?? loaded.PATH;
  try {
    requireOfficialWindowsSdk(loaded);
  } catch {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) throw new Error("LOCALAPPDATA is required to locate the user-local Windows SDK");
    const portableRoot = process.env.VIBECODING_WINDOWS_SDK_ROOT
      ?? join(localAppData, "VibeCoding", "toolchains", "windows-sdk-nuget-10.0.26100.9169");
    loaded = applyPortableWindowsSdk(loaded, portableRoot);
    requireOfficialWindowsSdk(loaded);
  }
  return loaded;
}

function firmwarePath(path: string, idfDirectory: string): string {
  if (path.startsWith("$IDF/")) return join(idfDirectory, path.slice("$IDF/".length));
  return join(FIRMWARE, path);
}

async function compileAndRunFixture(
  fixture: HostFixture,
  idfDirectory: string,
  environment: NodeJS.ProcessEnv,
  tempRoot: string,
): Promise<void> {
  const fixtureDirectory = join(tempRoot, fixture.name);
  await mkdir(fixtureDirectory, { recursive: true });
  const executable = join(fixtureDirectory, `${fixture.name}.exe`);
  const includePaths = fixture.includesBeforeMain
    ? [...(fixture.includes ?? []), "main"]
    : ["main", ...(fixture.includes ?? [])];
  const includes = includePaths.map((path) => `/I${firmwarePath(path, idfDirectory)}`);
  const sources = fixture.sources.map((path) => firmwarePath(path, idfDirectory));
  const compatibilityHeader = firmwarePath("tests/msvc_host_compat.h", idfDirectory);
  const { stdout, stderr } = await execFileAsync("cl.exe", [
    "/nologo", "/std:c++latest", "/utf-8", "/EHsc", "/W4", "/WX", "/D_CRT_SECURE_NO_WARNINGS",
    `/FI${compatibilityHeader}`,
    ...includes,
    ...sources,
    `/Fe:${executable}`,
    `/Fo:${fixtureDirectory}\\`,
  ], {
    cwd: fixtureDirectory,
    env: environment,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  await execFileAsync(executable, [], {
    cwd: fixtureDirectory,
    env: environment,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
}

/** No arguments runs every fixture; `--only a,b` runs the named fixtures in definition order. */
export function parseHostFixtureArguments(argv: readonly string[]): readonly HostFixture[] {
  if (argv.length === 0) return FIXTURES;
  if (argv.length !== 2 || argv[0] !== "--only") throw new Error("run-host-fixtures accepts only --only <name[,name...]>");
  const names = argv[1].split(",").map((name) => name.trim());
  if (names.some((name) => name === "")) throw new Error("--only requires a comma-separated list of fixture names");
  const known = new Set(FIXTURES.map((fixture) => fixture.name));
  const unknown = names.filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`Unknown host fixtures: ${unknown.join(", ")}`);
  if (new Set(names).size !== names.length) throw new Error("--only lists a fixture twice");
  return FIXTURES.filter((fixture) => names.includes(fixture.name));
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const selected = parseHostFixtureArguments(argv);
  if (process.platform !== "win32") throw new Error("The native MSVC host fixture launcher is Windows-only");
  const environment = await loadMsvcEnvironment();
  const projectDescription = JSON.parse(
    await readFile(join(FIRMWARE, "build", "project_description.json"), "utf8"),
  ) as { idf_path?: string };
  if (!projectDescription.idf_path) throw new Error("Firmware project description does not contain idf_path");
  const tempRoot = await mkdtemp(join(tmpdir(), "vibecoding-host-fixtures-"));
  let fixtureCount = 0;
  try {
    for (const fixture of selected) {
      await compileAndRunFixture(fixture, projectDescription.idf_path, environment, tempRoot);
      fixtureCount += 1;
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  process.stdout.write(`HOST_FIXTURES=${fixtureCount}\n`);
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(THIS_FILE).toLowerCase()) {
  main().catch((error: unknown) => {
    if (error && typeof error === "object") {
      const record = error as { message?: string; stdout?: string; stderr?: string };
      if (record.stdout) process.stderr.write(record.stdout);
      if (record.stderr) process.stderr.write(record.stderr);
      console.error(record.message ?? String(error));
    } else {
      console.error(String(error));
    }
    process.exitCode = 1;
  });
}
