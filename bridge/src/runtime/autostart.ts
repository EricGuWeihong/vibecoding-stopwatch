import { chmod, mkdir } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, posix, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { atomicPrivateWrite } from "./device-registry.ts";
import { runBridgeDoctor } from "./doctor.ts";
import { defaultBridgeConfigDirectory } from "./user-config-paths.ts";

export interface AutostartArtifact {
  readonly path: string;
  readonly contents: string;
}

interface AutostartOptions {
  readonly targetPlatform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly nodeExecutable?: string;
  readonly bridgeEntry?: string;
  readonly configDirectory?: string;
}

function safePath(value: string, name: string): string {
  if (!value || value.length > 2_048 || /[\x00\r\n]/u.test(value)) throw new Error(`Invalid ${name}`);
  return value;
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function cmd(value: string): string {
  return value.replaceAll("%", "%%").replaceAll('"', '""');
}

export function renderAutostartArtifact(options: AutostartOptions = {}): AutostartArtifact {
  const targetPlatform = options.targetPlatform ?? platform();
  const paths = targetPlatform === "win32" ? win32 : posix;
  const homeDirectory = options.homeDirectory ?? homedir();
  const environment = options.environment ?? process.env;
  const nodeExecutable = safePath(options.nodeExecutable ?? process.execPath, "Node executable path");
  const bridgeEntry = safePath(options.bridgeEntry ?? fileURLToPath(new URL("./start.ts", import.meta.url)), "Bridge entry path");
  const configDirectory = safePath(options.configDirectory ?? defaultBridgeConfigDirectory({
    platform: targetPlatform, homeDirectory, environment,
  }), "Bridge config directory");
  if (targetPlatform === "win32" && [nodeExecutable, bridgeEntry, configDirectory].some((value) => value.includes('"'))) {
    throw new Error("Windows autostart paths cannot contain a double quote");
  }
  // The Bridge writes this file itself (--log-file) and rotates it at 5 MiB,
  // keeping three files. The launcher's own redirect is discarded: a redirect
  // can only append, so the file it feeds has no upper bound.
  const logPath = paths.join(configDirectory, "bridge.log");

  if (targetPlatform === "darwin") {
    const outputPath = posix.join(homeDirectory, "Library", "LaunchAgents", "com.vibecoding.bridge.plist");
    return {
      path: outputPath,
      contents: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.vibecoding.bridge</string>
  <key>ProgramArguments</key>
  <array><string>${xml(nodeExecutable)}</string><string>${xml(bridgeEntry)}</string><string>--log-file</string><string>${xml(logPath)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
`,
    };
  }
  if (targetPlatform === "win32") {
    const appData = environment.APPDATA;
    if (!appData) throw new Error("APPDATA is required on Windows");
    const outputPath = win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "VibeCoding Bridge.cmd");
    return {
      path: outputPath,
      contents: `@echo off\r\nsetlocal DisableDelayedExpansion\r\nstart "" /B "${cmd(nodeExecutable)}" "${cmd(bridgeEntry)}" --log-file "${cmd(logPath)}" >NUL 2>&1\r\n`,
    };
  }
  throw new Error(`Autostart is not supported on ${targetPlatform}`);
}

function parseArguments(argv: readonly string[]): { readonly install: boolean } {
  if (argv.length === 0) return { install: false };
  if (argv.length === 1 && argv[0] === "--install") return { install: true };
  throw new Error("Usage: bridge:autostart [--install]");
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArguments(argv);
  const artifact = renderAutostartArtifact();
  if (!options.install) {
    process.stdout.write(`DRY RUN: would install ${artifact.path}\n`);
    process.stdout.write("Run bridge:doctor first, then rerun with --install.\n");
    return;
  }
  const report = await runBridgeDoctor();
  if (!report.configurationReady) {
    throw new Error("Bridge configuration is not READY; repair core configuration before installing autostart");
  }
  await mkdir(dirname(artifact.path), { recursive: true, mode: 0o700 });
  await atomicPrivateWrite(artifact.path, artifact.contents);
  await chmod(artifact.path, 0o700).catch(() => undefined);
  process.stdout.write(`Installed current-user VibeCoding autostart: ${artifact.path}\n`);
  process.stdout.write("The Bridge will start at the next sign-in; this command does not start or stop it now.\n");
}

export const autostartTest = { parseArguments };

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding autostart failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
