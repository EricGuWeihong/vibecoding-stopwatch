import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  loadWatchDeviceRegistry,
  removePairedWatchDevices,
  type PairedWatchDevice,
  type UnpairSelector,
} from "./device-registry.ts";
import { logText } from "./log-text.ts";
import { defaultBridgeConfigDirectory } from "./user-config-paths.ts";

const USAGE = `VibeCoding paired Watches

Usage:
  bridge:devices [--config-dir PATH]
      List paired Watches: device id, role, state and pairing time.
  bridge:unpair (--device <deviceId> | --all) [--config-dir PATH]
      Revoke one paired Watch, or all of them.

Unpairing deletes the Watch's key from this computer. A running Bridge refuses
that Watch from its next exchange; no restart is needed. The Watch itself is not
contacted and keeps showing its last state until it is paired again.
Keys are never printed.
`;

interface DevicesCliOptions {
  readonly command: "list" | "unpair";
  readonly configDirectory: string;
  readonly selector: UnpairSelector | null;
}

function parseArguments(argv: readonly string[]): DevicesCliOptions {
  const [command, ...rest] = argv;
  if (command !== "list" && command !== "unpair") throw new Error("Expected list or unpair");
  let configDirectory: string | undefined;
  let deviceId: string | undefined;
  let all = false;
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    if (key === "--all" && command === "unpair") {
      if (all) throw new Error("Duplicate argument --all");
      all = true;
      continue;
    }
    const value = rest[index + 1];
    if ((key !== "--config-dir" && !(key === "--device" && command === "unpair")) ||
        value === undefined || value.startsWith("--")) {
      throw new Error(`Invalid argument ${logText(key ?? "", 64)}`);
    }
    if (key === "--config-dir") {
      if (configDirectory !== undefined) throw new Error("Duplicate argument --config-dir");
      configDirectory = value;
    } else {
      if (deviceId !== undefined) throw new Error("Duplicate argument --device");
      deviceId = value;
    }
    index += 1;
  }
  if (deviceId !== undefined && (deviceId.length > 96 || /[\x00-\x1f\x7f]/u.test(deviceId))) {
    throw new Error("Invalid --device");
  }
  if (command === "unpair" && all === (deviceId !== undefined)) {
    throw new Error("Pass exactly one of --device <deviceId> or --all");
  }
  return {
    command,
    configDirectory: resolve(configDirectory ?? defaultBridgeConfigDirectory()),
    selector: command === "unpair" ? (all ? { all: true } : { deviceId: deviceId! }) : null,
  };
}

/** One line per Watch. The key and the session id are deliberately absent. */
export function describePairedDevice(device: PairedWatchDevice): string {
  const role = device.canControl ? "controller" : "viewer";
  const state = device.enabled ? "enabled" : "disabled";
  return `${logText(device.deviceId, 96)}  ${role}  ${state}  paired ${device.pairedAt ?? "(time not recorded)"}`;
}

async function loadOrEmpty(path: string): Promise<readonly PairedWatchDevice[] | null> {
  try {
    return (await loadWatchDeviceRegistry(path)).devices;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function main(argv = process.argv.slice(2),
                           write: (text: string) => void = (text) => void process.stdout.write(text)): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    write(USAGE);
    return;
  }
  const options = parseArguments(argv);
  const registryPath = join(options.configDirectory, "devices.json");
  const devices = await loadOrEmpty(registryPath);
  if (options.command === "list") {
    if (!devices || devices.length === 0) {
      write("No paired Watch.\n");
      return;
    }
    for (const device of devices) write(`${describePairedDevice(device)}\n`);
    return;
  }
  if (!devices) throw new Error("No paired Watch: the device registry does not exist");
  const removed = await removePairedWatchDevices(registryPath, options.selector!);
  if (removed.length === 0) {
    throw new Error("all" in options.selector! ? "No paired Watch to remove"
      : "No paired Watch has that device id; run bridge:devices to list them");
  }
  for (const device of removed) write(`Unpaired ${logText(device.deviceId, 96)}\n`);
  write("Its key is revoked on this computer. A running Bridge refuses it from the next exchange.\n");
}

export const devicesCliTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding devices failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
