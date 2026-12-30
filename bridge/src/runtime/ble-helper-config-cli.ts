import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { atomicPrivateWrite } from "./device-registry.ts";
import { loadBleHelperConfig } from "./ble-helper-config.ts";
import { defaultBleHelperConfigPath, defaultBridgeConfigDirectory } from "./user-config-paths.ts";

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MAC_HELPER = resolve(MODULE_DIRECTORY,
  "../../native/macos/build/VibeCodingBleHelper.app/Contents/MacOS/VibeCodingBleHelper");

interface BleHelperSetupOptions {
  readonly configDirectory: string;
  readonly executablePath: string;
}

const USAGE = `VibeCoding BLE helper setup

Usage: bridge:ble-helper-config [--helper /absolute/path/to/helper] [--config-dir PATH]

On macOS, --helper defaults to the locally built signed helper. On Windows, pass the
absolute path to VibeCodingBleHelper.exe in the current user's profile; admin rights
are not required. The setting is stored in the current-user VibeCoding directory.
`;

export function parseBleHelperSetupArguments(
  argv: readonly string[],
  targetPlatform: NodeJS.Platform = platform(),
): BleHelperSetupOptions | "help" {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return "help";
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!["--helper", "--config-dir"].includes(key) || !value || value.startsWith("--") || values.has(key)) {
      throw new Error("Usage: bridge:ble-helper-config [--helper PATH] [--config-dir PATH]");
    }
    values.set(key, value);
  }
  const configuredHelper = values.get("--helper");
  if (targetPlatform !== "darwin" && targetPlatform !== "win32") {
    throw new Error("BLE helper setup supports macOS and Windows only");
  }
  if (!configuredHelper && targetPlatform === "win32") {
    throw new Error("Windows setup requires --helper with the absolute .exe path");
  }
  return {
    configDirectory: resolve(values.get("--config-dir") ?? defaultBridgeConfigDirectory()),
    executablePath: resolve(configuredHelper ?? DEFAULT_MAC_HELPER),
  };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseBleHelperSetupArguments(argv);
  if (options === "help") { process.stdout.write(USAGE); return; }
  await access(options.executablePath);
  const executableSha256 = createHash("sha256").update(await readFile(options.executablePath)).digest("hex");
  const output = join(options.configDirectory, "ble-helper.json");
  await atomicPrivateWrite(output, `${JSON.stringify({
    version: 2,
    executablePath: options.executablePath,
    executableSha256,
  }, null, 2)}\n`);
  await loadBleHelperConfig(output);
  process.stdout.write(`BLE helper config saved: ${output}\nRestart VibeCoding Bridge to enable BLE fallback.\n`);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding BLE helper setup failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}

export const bleHelperSetupDefaults = { macHelper: DEFAULT_MAC_HELPER, configPath: defaultBleHelperConfigPath };
