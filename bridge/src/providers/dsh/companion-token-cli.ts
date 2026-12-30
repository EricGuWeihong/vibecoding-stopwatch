import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { atomicPrivateWrite } from "../../runtime/device-registry.ts";
import { readPrivateFile } from "../../runtime/secure-file.ts";
import { defaultBridgeConfigDirectory } from "../../runtime/user-config-paths.ts";
import { parseDshCompanionConfig } from "./companion-config.ts";
import { assertHighEntropyToken, generateCompanionToken } from "./companion-token.ts";

export const DSH_COMPANION_TOKEN_FILE = "deepseek-harness-companion.token";
export const DSH_COMPANION_CONFIG_FILE = "deepseek-harness-companion.json";
/** Variables that distributed secrets before companion 0.1.8. Nothing reads them any more. */
export const DSH_COMPANION_LEGACY_ENVIRONMENT = [
  "VIBECODING_HARNESS_COMPANION_TOKEN",
  "VIBECODING_HARNESS_RENDERER_TOKEN",
] as const;

interface Options {
  readonly configDirectory: string;
  readonly port: number | null;
  readonly rotate: boolean;
  readonly check: boolean;
}

const USAGE = [
  "Usage: companion:token [--config-dir PATH] [--port 27971] [--rotate | --check]",
  "",
  "Creates the private token shared by the Bridge and the DSH companion plugin and",
  "the Bridge companion config next to it. The token is never printed.",
  "  --rotate   replace an existing token (restart the Bridge and DeepSeek Harness Desktop afterwards)",
  "  --check    verify that the existing token file is private and well formed; writes nothing",
  "",
].join("\n");

function parseArguments(argv: readonly string[]): Options {
  let configDirectory: string | undefined;
  let port: number | null = null;
  let rotate = false;
  let check = false;
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === "--rotate" && !rotate) { rotate = true; continue; }
    if (key === "--check" && !check) { check = true; continue; }
    const value = argv[index + 1];
    if ((key !== "--config-dir" && key !== "--port") || value === undefined || value.startsWith("--")) {
      throw new Error(`Invalid companion token argument ${key ?? ""}`);
    }
    if (key === "--config-dir") {
      if (configDirectory !== undefined) throw new Error("Duplicate --config-dir");
      configDirectory = value;
    } else {
      if (port !== null) throw new Error("Duplicate --port");
      port = Number(value);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid companion port");
    }
    index += 1;
  }
  if (rotate && check) throw new Error("--rotate and --check cannot be combined");
  return { configDirectory: resolve(configDirectory ?? defaultBridgeConfigDirectory()), port, rotate, check };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function existingPort(configPath: string): Promise<number | null> {
  try {
    return parseDshCompanionConfig(JSON.parse(await readFile(configPath, "utf8"))).port;
  } catch {
    return null;
  }
}

export interface CompanionTokenCliDependencies {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly write?: (text: string) => void;
}

export async function main(argv = process.argv.slice(2), dependencies: CompanionTokenCliDependencies = {}): Promise<void> {
  const write = dependencies.write ?? ((text: string) => { process.stdout.write(text); });
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    write(USAGE);
    return;
  }
  const options = parseArguments(argv);
  const tokenPath = join(options.configDirectory, DSH_COMPANION_TOKEN_FILE);
  const configPath = join(options.configDirectory, DSH_COMPANION_CONFIG_FILE);

  if (options.check) {
    assertHighEntropyToken((await readPrivateFile(tokenPath, 512)).toString("utf8").trim());
    write(`Companion token file is private and well formed: ${tokenPath}\n`);
  } else {
    if (!options.rotate && await exists(tokenPath)) {
      throw new Error(`a companion token already exists at ${tokenPath}; pass --rotate to replace it`);
    }
    const port = options.port ?? await existingPort(configPath) ?? 27971;
    await atomicPrivateWrite(tokenPath, `${generateCompanionToken()}\n`);
    const config = parseDshCompanionConfig({ version: 1, enabled: true, port, tokenPath });
    await atomicPrivateWrite(configPath, `${JSON.stringify(config, null, 2)}\n`);
    write(`Companion token ${options.rotate ? "replaced" : "created"}: ${tokenPath}\n`);
    write(`Bridge companion config saved: ${configPath}\n`);
    write("The companion plugin reads the same token file by default.\n");
    write("Restart the Bridge, then fully quit and reopen DeepSeek Harness Desktop.\n");
  }

  const environment = dependencies.environment ?? process.env;
  for (const name of DSH_COMPANION_LEGACY_ENVIRONMENT) {
    if (environment[name] === undefined) continue;
    write(`WARNING: ${name} is set in this environment. Since companion 0.1.8 it is ignored, ` +
      "but every process you start can still read it. Delete the user-level variable " +
      `([Environment]::SetEnvironmentVariable('${name}', $null, 'User') in PowerShell) and sign in again.\n`);
  }
}

export const companionTokenCliTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding companion token setup failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
