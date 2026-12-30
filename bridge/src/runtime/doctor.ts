import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { resolveVoiceRuntimeEnvironment } from "../asr/voice-user-config.ts";
import { createVoiceSinkFactoryFromEnvironment } from "../asr/voice-runtime.ts";
import { loadClaudePermissionHookConfig } from "../providers/claude/permission-hook-config.ts";
import { loadWatchDeviceRegistry } from "./device-registry.ts";
import { loadBridgeRuntimeConfigFile } from "./runtime-config.ts";
import {
  defaultBridgeConfigDirectory,
  defaultBleHelperConfigPath,
  defaultBridgeRuntimeConfigPath,
  defaultClaudeHookRuntimeConfigPath,
  defaultVoiceRuntimeConfigPath,
} from "./user-config-paths.ts";
import { loadBleHelperConfig } from "./ble-helper-config.ts";
import { loadBridgeHealthFile, type BridgeHealthReadOptions } from "./bridge-health.ts";
import { windowsPowerShellPath } from "./windows-system-paths.ts";

const execFileAsync = promisify(execFile);
type CheckStatus = "ready" | "missing" | "invalid" | "unsupported" | "not_ready" | "stale";

export interface DoctorCheck {
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface DoctorReport {
  readonly version: 2;
  readonly configurationReady: boolean;
  readonly bridgeReady: boolean;
  readonly linkConnected: boolean;
  readonly snapshotFresh: boolean;
  readonly node: DoctorCheck;
  readonly platform: DoctorCheck;
  readonly runtime: DoctorCheck;
  readonly watch: DoctorCheck;
  readonly voice: DoctorCheck;
  readonly claudeHook: DoctorCheck;
  readonly ble: DoctorCheck;
  readonly usb: DoctorCheck;
  readonly health: DoctorCheck;
  readonly process: DoctorCheck;
  readonly listener: DoctorCheck;
  readonly bleGatt: DoctorCheck;
  readonly authentication: DoctorCheck;
  readonly snapshot: DoctorCheck;
}

interface DoctorOptions {
  readonly configDirectory?: string;
  readonly targetPlatform?: NodeJS.Platform;
  readonly nodeVersion?: string;
  readonly findUsbPorts?: (targetPlatform: NodeJS.Platform) => Promise<readonly string[]>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly healthPath?: string;
  readonly now?: () => Date;
  readonly healthThresholds?: Omit<BridgeHealthReadOptions, "now">;
}

function errorDetail(error: unknown): string {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return "not configured";
  return error instanceof Error ? error.message : "unknown validation error";
}

async function configuredCheck(
  path: string,
  validate: () => Promise<void>,
  readyDetail: string,
): Promise<DoctorCheck> {
  try {
    await access(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { status: "missing", detail: "not configured" };
    }
    return { status: "invalid", detail: errorDetail(error) };
  }
  try {
    await validate();
    return { status: "ready", detail: readyDetail };
  } catch (error) {
    return { status: "invalid", detail: errorDetail(error) };
  }
}

export async function findWatchUsbPorts(targetPlatform: NodeJS.Platform): Promise<readonly string[]> {
  if (targetPlatform === "win32") {
    const { stdout } = await execFileAsync(windowsPowerShellPath(), [
      "-NoProfile", "-NonInteractive", "-Command", "[System.IO.Ports.SerialPort]::GetPortNames()",
    ], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
    return stdout.split(/\r?\n/u).map((value) => value.trim()).filter((value) => /^COM\d+$/iu.test(value));
  }
  if (targetPlatform !== "darwin" && targetPlatform !== "linux") return [];
  const names = await readdir("/dev");
  return names.filter((name) => targetPlatform === "darwin"
    ? /^cu\.usbmodem[\w.-]+$/u.test(name)
    : /^tty(?:ACM|USB)\d+$/u.test(name)).map((name) => `/dev/${name}`);
}

export async function runBridgeDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const targetPlatform = options.targetPlatform ?? platform();
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10);
  const node: DoctorCheck = nodeMajor >= 24
    ? { status: "ready", detail: `Node ${nodeVersion}` }
    : { status: "invalid", detail: `Node 24 or newer is required; found ${nodeVersion}` };
  const platformCheck: DoctorCheck = targetPlatform === "darwin" || targetPlatform === "win32"
    ? { status: "ready", detail: targetPlatform === "darwin" ? "macOS" : "Windows" }
    : { status: "unsupported", detail: `unsupported production platform ${targetPlatform}` };
  const directory = resolve(options.configDirectory ?? defaultBridgeConfigDirectory());
  const runtimePath = options.configDirectory ? join(directory, "runtime.json") : defaultBridgeRuntimeConfigPath();
  let runtimeConfig: Awaited<ReturnType<typeof loadBridgeRuntimeConfigFile>> | null = null;
  const runtime = await configuredCheck(runtimePath, async () => {
    runtimeConfig = await loadBridgeRuntimeConfigFile(runtimePath);
  }, "TLS runtime configuration is valid");
  const watch: DoctorCheck = runtimeConfig ? await (async () => {
    try {
      const registry = await loadWatchDeviceRegistry(runtimeConfig!.deviceRegistryPath);
      const enabled = registry.devices.filter((device) => device.enabled);
      const controllers = enabled.filter((device) => device.canControl);
      return controllers.length === 1
        ? { status: "ready", detail: `${enabled.length} enabled Watch; controller assigned` } as const
        : { status: "invalid", detail: "no enabled controller Watch is assigned" } as const;
    } catch (error) {
      return { status: errorDetail(error) === "not configured" ? "missing" : "invalid", detail: errorDetail(error) };
    }
  })() : { status: "missing", detail: "runtime must be configured first" };
  const voicePath = options.configDirectory ? join(directory, "voice.json") : defaultVoiceRuntimeConfigPath();
  let voice: DoctorCheck;
  try {
    const voiceProfile = await resolveVoiceRuntimeEnvironment(
      voicePath, options.environment ?? process.env, targetPlatform);
    if (voiceProfile.source === "disabled") {
      voice = { status: "missing", detail: "not configured" };
    } else {
      if (!createVoiceSinkFactoryFromEnvironment(voiceProfile.environment)) {
        throw new Error("Voice profile is disabled");
      }
      voice = { status: "ready", detail: `Bailian ASR profile is valid (${voiceProfile.source})` };
    }
  } catch (error) {
    voice = { status: "invalid", detail: errorDetail(error) };
  }
  const hookPath = options.configDirectory ? join(directory, "claude-hook.json") : defaultClaudeHookRuntimeConfigPath();
  const claudeHook = await configuredCheck(hookPath, async () => {
    const hook = await loadClaudePermissionHookConfig(hookPath, targetPlatform);
    if (!hook) throw new Error("Claude Hook is not configured");
  }, "Claude PermissionRequest Hook configuration is valid");
  const blePath = options.configDirectory ? join(directory, "ble-helper.json") : defaultBleHelperConfigPath();
  const bleConfigured = await configuredCheck(blePath, async () => {
    const config = await loadBleHelperConfig(blePath, targetPlatform);
    if (!config) throw new Error("BLE helper is not configured");
  }, "native BLE helper configuration is valid");
  // BLE is optional: without a helper the Watch simply uses Wi-Fi (its factory
  // default). Reported, never counted against readiness.
  const bleOptional = bleConfigured.status === "missing";
  const ble: DoctorCheck = bleOptional ? { status: "missing", detail: "not configured (Wi-Fi only)" } : bleConfigured;
  let usb: DoctorCheck;
  try {
    const ports = await (options.findUsbPorts ?? findWatchUsbPorts)(targetPlatform);
    usb = ports.length === 1
      ? { status: "ready", detail: "one Watch USB port detected" }
      : ports.length === 0
        ? { status: "missing", detail: "no Watch USB port detected (not required for daily use)" }
        : { status: "invalid", detail: `${ports.length} candidate USB ports; pairing requires an explicit port` };
  } catch (error) {
    usb = { status: "invalid", detail: errorDetail(error) };
  }
  const unavailable = (status: "missing" | "invalid", detail: string) => ({ status, detail } as const);
  const healthPath = options.healthPath ?? join(directory, "bridge-health.json");
  let health: DoctorCheck;
  let processCheck: DoctorCheck;
  let listener: DoctorCheck;
  let bleGatt: DoctorCheck;
  let authentication: DoctorCheck;
  let snapshot: DoctorCheck;
  try {
    const assessment = await loadBridgeHealthFile(healthPath, {
      ...options.healthThresholds,
      now: options.now,
    });
    if (!assessment.fresh) {
      health = { status: "stale", detail: "runtime health heartbeat is stale" };
      processCheck = listener = bleGatt = authentication = snapshot =
        { status: "stale", detail: "runtime health heartbeat is stale" };
    } else {
      health = { status: "ready", detail: "runtime health heartbeat is fresh" };
      processCheck = assessment.record.bridge.process === "running"
        ? { status: "ready", detail: "Bridge process reports running" }
        : { status: "not_ready", detail: `Bridge process reports ${assessment.record.bridge.process}` };
      listener = assessment.record.bridge.listener === "listening"
        ? { status: "ready", detail: "Bridge listener reports listening" }
        : { status: "not_ready", detail: "Bridge listener is not listening" };
      bleGatt = assessment.record.ble.gatt === "ready"
        ? { status: "ready", detail: "BLE GATT session reports ready" }
        : assessment.record.ble.gatt === "disabled"
          ? bleOptional
            ? { status: "missing", detail: "not configured (Wi-Fi only)" }
            : { status: "not_ready", detail: "BLE runtime is disabled" }
          : { status: "not_ready", detail: "BLE GATT session is not ready" };
      authentication = assessment.record.authentication.result === "none"
        ? { status: "missing", detail: "no authenticated Watch exchange recorded" }
        : assessment.record.authentication.result === "rejected"
          ? { status: "not_ready", detail: "most recent Watch authentication exchange was rejected" }
          : assessment.authenticationFresh
          ? { status: "ready", detail: "authenticated Watch exchange is recent" }
          : { status: "stale", detail: "authenticated Watch exchange is stale" };
      snapshot = assessment.record.snapshot.lastPublishedAt === null
        ? { status: "missing", detail: "no Watch snapshot publication recorded" }
        : assessment.snapshotFresh
          ? { status: "ready", detail: "Watch snapshot publication is recent" }
          : { status: "stale", detail: "Watch snapshot publication is stale" };
    }
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    const unavailableCheck = unavailable(missing ? "missing" : "invalid", missing
      ? "runtime health is not available"
      : `runtime health is invalid: ${errorDetail(error)}`);
    health = processCheck = listener = bleGatt = authentication = snapshot = unavailableCheck;
  }
  const configurationReady = node.status === "ready" && platformCheck.status === "ready" &&
    runtime.status === "ready" && watch.status === "ready";
  const bridgeReady = configurationReady && processCheck.status === "ready" && listener.status === "ready";
  const linkConnected = bridgeReady && bleGatt.status === "ready" && authentication.status === "ready";
  return {
    version: 2,
    configurationReady,
    bridgeReady,
    linkConnected,
    snapshotFresh: snapshot.status === "ready",
    node, platform: platformCheck, runtime, watch, voice, claudeHook, ble, usb,
    health, process: processCheck, listener, bleGatt, authentication, snapshot,
  };
}

function parseArguments(argv: readonly string[]): { readonly configDirectory?: string; readonly json: boolean } {
  let configDirectory: string | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--json" && !json) { json = true; continue; }
    if (value === "--config-dir" && configDirectory === undefined && argv[index + 1] && !argv[index + 1]!.startsWith("--")) {
      configDirectory = resolve(argv[++index]!);
      continue;
    }
    throw new Error("Usage: bridge:doctor [--config-dir PATH] [--json]");
  }
  return { ...(configDirectory ? { configDirectory } : {}), json };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArguments(argv);
  const report = await runBridgeDoctor({ configDirectory: options.configDirectory });
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`VibeCoding configuration: ${report.configurationReady ? "READY" : "NOT READY"}\n`);
    process.stdout.write(`VibeCoding Bridge: ${report.bridgeReady ? "RUNNING" : "NOT RUNNING"}\n`);
    process.stdout.write(`VibeCoding Watch link: ${report.linkConnected ? "CONNECTED" : "NOT CONNECTED"}\n`);
    for (const key of ["node", "platform", "runtime", "watch", "voice", "claudeHook", "ble", "usb",
      "health", "process", "listener", "bleGatt", "authentication", "snapshot"] as const) {
      const check = report[key];
      process.stdout.write(`${key.padEnd(11)} ${check.status.toUpperCase().padEnd(11)} ${check.detail}\n`);
    }
  }
  if (!report.bridgeReady) process.exitCode = 1;
}

export const bridgeDoctorTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding doctor failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
