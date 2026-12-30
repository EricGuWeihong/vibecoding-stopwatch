import {
  X509Certificate,
  createPrivateKey,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import { startConfiguredBridge } from "../runtime/start.ts";
import { atomicPrivateWrite, loadWatchDeviceRegistry, upsertPairedWatchDevice } from "../runtime/device-registry.ts";
import { defaultBridgeConfigDirectory } from "../runtime/user-config-paths.ts";
import { windowsPowerShellPath } from "../runtime/windows-system-paths.ts";
import { loadBridgeRuntimeConfigFile, parseListenHost } from "../runtime/runtime-config.ts";
import { windowsBridgeHostname } from "../network/bridge-hostname.ts";
import { pairWatch } from "./pair-watch.ts";
import { openUsbPairingTransport } from "./open-usb-pairing-transport.ts";
import { generateBridgeCertificate } from "./tls-certificate.ts";
import type { PairingRequestTransport } from "./usb-transport.ts";
import { preflightPairedWatchWifi, updatePairedWatchWifi } from "./wifi-maintenance.ts";
import { preflightWatchPairing } from "./windows-pairing-preflight.ts";

interface CliOptions {
  port?: string;
  username?: string;
  bridgeHost?: string;
  listenHost?: string;
  secretsFromStdin: boolean;
  hostId: string;
  hostDisplayName: string;
  bridgePort: number;
  configDirectory: string;
  rotateTls: boolean;
  startBridge: boolean;
  wifiSsid?: string;
  skipWifi: boolean;
  updateWifi: boolean;
}

const execFileAsync = promisify(execFile);
const BRIDGE_CERTIFICATE_NAME = "localhost";

export interface PairingCliDependencies {
  readonly openTransport?: (port: string) => Promise<PairingRequestTransport>;
  /** Supplies standard input for `--secrets-stdin`; defaults to the process's own. */
  readonly readStandardInput?: () => Promise<string>;
}

const PAIRING_USAGE = `VibeCoding secure pairing

Usage: bridge:pair [--port /dev/cu.usbmodem101|COM3] [options]

With one connected Watch, the USB port and LAN address are detected automatically.
The one-time code and Wi-Fi password are read locally with hidden input.
They are never accepted as command-line arguments, where other programs and
the shell history could read them. For unattended use pass --secrets-stdin and
write them to standard input, one per line: the one-time code, then the Wi-Fi
password (with --update-wifi: the Wi-Fi password only).
Use --skip-wifi when the Watch already has Wi-Fi configured.
Use --update-wifi after pairing to add a network without entering another code.

--listen-host <address> chooses the address the Bridge listens on. By default
pairing keeps the address already configured; on a first pairing it uses this
computer's LAN address when there is exactly one, so the Bridge is not reachable
from other networks the computer is attached to, and otherwise every interface
(::). A specific address stops matching if the network assigns a different one;
pass --listen-host :: to listen on every interface instead.
`;

const SECRET_ARGUMENTS: Readonly<Record<string, string>> = {
  "--code": "the one-time pairing code",
  "--wifi-password": "the Wi-Fi password",
};

function parseArguments(argv: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === "--rotate-tls" || key === "--no-start" || key === "--skip-wifi" || key === "--update-wifi" ||
        key === "--secrets-stdin") {
      flags.add(key);
      continue;
    }
    if (key in SECRET_ARGUMENTS || Object.keys(SECRET_ARGUMENTS).some((name) => key.startsWith(`${name}=`))) {
      // Refused outright, and without echoing the value: an argument is visible
      // to every process on the machine and is kept in the shell history.
      const name = key.split("=", 1)[0]!;
      throw new Error(`${name} is not accepted on the command line, because ${SECRET_ARGUMENTS[name]} would be ` +
        "visible to other programs and saved in the shell history. Enter it when prompted, or use --secrets-stdin.");
    }
    if (!key.startsWith("--") || index + 1 >= argv.length || argv[index + 1].startsWith("--")) {
      throw new Error(`Invalid argument ${key}`);
    }
    if (values.has(key)) throw new Error(`Duplicate argument ${key}`);
    values.set(key, argv[++index]);
  }
  const allowed = new Set(["--port", "--username", "--bridge-host", "--listen-host", "--host-id", "--host-name", "--bridge-port", "--config-dir", "--wifi-ssid"]);
  for (const key of values.keys()) if (!allowed.has(key)) throw new Error(`Unknown argument ${key}`);
  const port = values.get("--port");
  const hostId = values.get("--host-id") ?? hostname().toLowerCase().replace(/[^a-z0-9._-]/gu, "-").slice(0, 96);
  const hostDisplayName = values.get("--host-name") ?? hostname().slice(0, 64);
  if (!hostDisplayName || Buffer.byteLength(hostDisplayName, "utf8") > 64 || /[\x00-\x1f\x7f]/u.test(hostDisplayName)) {
    throw new Error("invalid --host-name");
  }
  const bridgePort = Number(values.get("--bridge-port") ?? "9443");
  if (!Number.isInteger(bridgePort) || bridgePort < 1024 || bridgePort > 65535) throw new Error("invalid --bridge-port");
  const listenHost = values.get("--listen-host");
  if (listenHost !== undefined) parseListenHost(listenHost);
  return {
    port,
    username: values.get("--username"),
    bridgeHost: values.get("--bridge-host"),
    listenHost,
    secretsFromStdin: flags.has("--secrets-stdin"),
    hostId,
    hostDisplayName,
    bridgePort,
    configDirectory: resolve(values.get("--config-dir") ?? defaultBridgeConfigDirectory()),
    rotateTls: flags.has("--rotate-tls"),
    startBridge: !flags.has("--no-start"),
    wifiSsid: values.get("--wifi-ssid"),
    skipWifi: flags.has("--skip-wifi"),
    updateWifi: flags.has("--update-wifi"),
  };
}

export function selectDetectedPairingPort(
  targetPlatform: NodeJS.Platform,
  names: readonly string[],
): string {
  const candidates = [...new Set(names)].filter((name) => targetPlatform === "win32"
    ? /^COM\d+$/iu.test(name)
    : targetPlatform === "darwin"
      ? /^\/dev\/cu\.usbmodem[\w.-]+$/u.test(name)
      : /^\/dev\/tty(?:ACM|USB)\d+$/u.test(name));
  if (candidates.length !== 1) {
    throw new Error(`Cannot select one Watch USB port (${candidates.join(", ") || "none"}); pass --port`);
  }
  return candidates[0];
}

async function detectPairingPort(): Promise<string> {
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync(windowsPowerShellPath(), [
      "-NoProfile", "-NonInteractive", "-Command", "[System.IO.Ports.SerialPort]::GetPortNames()",
    ], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    return selectDetectedPairingPort("win32", stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean));
  }
  const names = await readdir("/dev");
  const prefix = process.platform === "darwin" ? "/dev/cu." : "/dev/";
  return selectDetectedPairingPort(process.platform, names.map((name) => `${prefix}${name.replace(/^cu\./u, "")}`));
}

function selectBridgeHost(
  explicit: string | undefined,
  targetPlatform: NodeJS.Platform = process.platform,
  localHostname: string = hostname(),
  pairedHostId?: string,
): string {
  if (explicit) return explicit;
  if (targetPlatform === "darwin" && /^[A-Za-z0-9.-]+\.local$/u.test(localHostname)) {
    return localHostname;
  }
  if (targetPlatform === "win32") {
    return windowsBridgeHostname(pairedHostId ?? localHostname.toLowerCase()
      .replace(/[^a-z0-9._-]/gu, "-").slice(0, 96));
  }
  const candidates = new Set<string>();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === "IPv4") candidates.add(address.address);
    }
  }
  if (candidates.size !== 1) {
    throw new Error(`Cannot select one LAN IPv4 address (${[...candidates].join(", ") || "none"}); pass --bridge-host`);
  }
  return [...candidates][0];
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function ensureTls(
  keyPath: string,
  certPath: string,
  hostId: string,
  bridgeHost: string,
  rotate: boolean,
): Promise<{ privateKeyPem: string; certificatePem: string }> {
  const keyExists = await exists(keyPath);
  const certExists = await exists(certPath);
  if (keyExists !== certExists) throw new Error("TLS key/certificate pair is incomplete; restore it or use a new config directory");
  if (keyExists && !rotate) {
    const [privateKeyPem, certificatePem] = await Promise.all([readFile(keyPath, "utf8"), readFile(certPath, "utf8")]);
    const certificate = new X509Certificate(certificatePem);
    const hostMatches = certificate.checkHost(BRIDGE_CERTIFICATE_NAME) === BRIDGE_CERTIFICATE_NAME;
    const challenge = randomBytes(32);
    const signature = sign("sha256", challenge, createPrivateKey(privateKeyPem));
    if (!hostMatches || !verify("sha256", challenge, certificate.publicKey, signature)) {
      throw new Error("Existing TLS identity is invalid; restore it or re-pair all Watches with --rotate-tls");
    }
    return { privateKeyPem, certificatePem };
  }
  const generated = generateBridgeCertificate(hostId, [bridgeHost, "localhost"]);
  await atomicPrivateWrite(keyPath, generated.privateKeyPem);
  await atomicPrivateWrite(certPath, generated.certificatePem);
  return generated;
}

async function question(text: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await terminal.question(text)).trim();
  } finally {
    terminal.close();
  }
}

async function secretQuestion(text: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) throw new Error("secret input requires an interactive terminal");
  process.stdout.write(text);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise<string>((resolveSecret, rejectSecret) => {
    let value = "";
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: Buffer | string) => {
      const input = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      for (const character of input) {
        if (character === "\r" || character === "\n") {
          cleanup();
          resolveSecret(value);
          return;
        }
        if (character === "\u0003") {
          cleanup();
          rejectSecret(new Error("input cancelled"));
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = [...value].slice(0, -1).join("");
        } else if (character >= " ") {
          value += character;
        }
      }
    };
    process.stdin.on("data", onData);
  });
}

interface PromptedSetup {
  username: string;
  shortCode: string;
  wifiSsid?: string;
  wifiPassword?: string;
}

async function readProcessStandardInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > 1_024) throw new Error("--secrets-stdin input is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Secrets piped on standard input, one per line. A pipe is private to the two
 * processes at its ends, unlike an argument list. Only the line terminator is
 * removed; a password may legitimately begin or end with a space.
 */
async function readSecretLines(expected: number, dependencies: PairingCliDependencies): Promise<string[]> {
  const text = await (dependencies.readStandardInput ?? readProcessStandardInput)();
  const lines = text.replace(/\r?\n$/u, "").split(/\r?\n/u);
  if (lines.length !== expected || lines.some((line) => line.length === 0 || /[\x00-\x1f\x7f]/u.test(line))) {
    throw new Error(`--secrets-stdin expects exactly ${expected} non-empty line(s) on standard input`);
  }
  return lines;
}

async function promptSetup(options: CliOptions, dependencies: PairingCliDependencies): Promise<PromptedSetup> {
  if (options.secretsFromStdin) {
    if (!options.username) throw new Error("--username is required with --secrets-stdin");
    const [shortCode, wifiPassword] = await readSecretLines(options.wifiSsid === undefined ? 1 : 2, dependencies);
    return { username: options.username, shortCode: shortCode!, wifiSsid: options.wifiSsid, wifiPassword };
  }
  if (!process.stdin.isTTY) {
    throw new Error("Pairing needs an interactive terminal for the one-time code, or --secrets-stdin");
  }
  const username = options.username ?? await question("Watch USB username: ");
  const shortCode = await secretQuestion("Watch one-time code (hidden): ");
  let wifiSsid = options.wifiSsid;
  let wifiPassword: string | undefined;
  if (wifiSsid !== undefined) {
    wifiPassword = await secretQuestion("Wi-Fi password (hidden): ");
  } else if (!options.skipWifi) {
    const configure = (await question("Add Wi-Fi in this encrypted pairing? [Y/n]: ")).toLowerCase();
    if (configure !== "n" && configure !== "no") {
      wifiSsid = await question("Wi-Fi SSID: ");
      wifiPassword = await secretQuestion("Wi-Fi password (hidden): ");
    }
  }
  return { username, shortCode, wifiSsid, wifiPassword };
}

async function promptWifiUpdate(
  options: CliOptions,
  dependencies: PairingCliDependencies,
): Promise<{ wifiSsid: string; wifiPassword: string }> {
  if (options.secretsFromStdin) {
    if (options.wifiSsid === undefined) throw new Error("--wifi-ssid is required with --secrets-stdin");
    const [wifiPassword] = await readSecretLines(1, dependencies);
    return { wifiSsid: options.wifiSsid, wifiPassword: wifiPassword! };
  }
  if (!process.stdin.isTTY) {
    throw new Error("Wi-Fi maintenance needs an interactive terminal for the password, or --secrets-stdin");
  }
  return {
    wifiSsid: options.wifiSsid ?? await question("Wi-Fi SSID: "),
    wifiPassword: await secretQuestion("Wi-Fi password (hidden): "),
  };
}

type NetworkInterfaces = ReturnType<typeof networkInterfaces>;

/**
 * The address the Bridge should listen on, with the reason for choosing it.
 *
 * Order of preference: an explicit `--listen-host`; the address an existing
 * configuration already uses, so that pairing another Watch never changes how
 * a working Bridge is reached; then, on a first pairing, the one LAN address of
 * this computer. Every interface (`::`) is the fallback whenever a single
 * address cannot serve the Watch:
 *
 * - macOS publishes its `.local` name with IPv6 records as well, and a Watch
 *   that resolves one of those cannot reach an IPv4-only listener;
 * - with several LAN addresses there is no telling which network the Watch is on.
 */
export function selectListenHost(input: {
  readonly explicit?: string;
  readonly existing?: string | null;
  readonly bridgeHost: string;
  readonly platform: NodeJS.Platform;
  readonly interfaces?: NetworkInterfaces;
}): { readonly host: string; readonly reason: string } {
  if (input.explicit !== undefined) return { host: parseListenHost(input.explicit), reason: "--listen-host" };
  if (input.existing) return { host: parseListenHost(input.existing), reason: "kept from the existing configuration" };
  const local = new Set<string>();
  for (const addresses of Object.values(input.interfaces ?? networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === "IPv4" && !address.address.startsWith("169.254.")) {
        local.add(address.address);
      }
    }
  }
  if (isIP(input.bridgeHost) === 4 && local.has(input.bridgeHost)) {
    return { host: input.bridgeHost, reason: "the LAN address given as --bridge-host" };
  }
  if (input.platform === "darwin") {
    return { host: "::", reason: "every interface: the macOS .local name also resolves to IPv6 addresses" };
  }
  if (local.size === 1) return { host: [...local][0]!, reason: "this computer's only LAN address" };
  return { host: "::", reason: local.size === 0
    ? "every interface: no LAN address is assigned yet"
    : "every interface: several LAN addresses are assigned" };
}

export async function main(argv = process.argv.slice(2), dependencies: PairingCliDependencies = {}): Promise<void> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(PAIRING_USAGE);
    return;
  }
  const options = parseArguments(argv);
  const keyPath = join(options.configDirectory, "bridge-key.pem");
  const certPath = join(options.configDirectory, "bridge-cert.pem");
  const registryPath = join(options.configDirectory, "devices.json");
  const runtimePath = join(options.configDirectory, "runtime.json");
  // Maintenance must retain the identity of the configured Bridge even when
  // the OS computer name has changed since its original pairing.
  const pairedHostId = options.updateWifi && !options.bridgeHost && process.platform === "win32"
    ? (await loadBridgeRuntimeConfigFile(runtimePath)).hostId : options.hostId;
  const bridgeHost = selectBridgeHost(options.bridgeHost, process.platform, hostname(), pairedHostId);
  const port = options.port ?? await detectPairingPort();
  const transport = await (dependencies.openTransport ?? openUsbPairingTransport)(port);
  try {
    if (options.updateWifi) {
      const registry = await loadWatchDeviceRegistry(registryPath);
      const probe = await preflightPairedWatchWifi(transport, registry.devices);
      const credentials = await promptWifiUpdate(options, dependencies);
      const updated = await updatePairedWatchWifi(transport, registry.devices, {
        bridgeHost,
        bridgePort: options.bridgePort,
        wifiSsid: credentials.wifiSsid,
        wifiPassword: credentials.wifiPassword,
      });
      if (updated.deviceId !== probe.deviceId) throw new Error("Watch changed during USB Wi-Fi maintenance");
      process.stdout.write(`Updated ${updated.deviceId} Wi-Fi and Bridge address to ${updated.bridgeUrl}\n`);
      return;
    }
    const probe = await preflightWatchPairing(transport);
    const credentials = await promptSetup(options, dependencies);
    const tls = await ensureTls(keyPath, certPath, options.hostId, bridgeHost, options.rotateTls);
    const paired = await pairWatch(transport, {
      username: credentials.username,
      shortCode: credentials.shortCode,
      bridgeHost,
      bridgePort: options.bridgePort,
      hostId: options.hostId,
      hostDisplayName: options.hostDisplayName,
      certificatePem: tls.certificatePem,
      wifiSsid: credentials.wifiSsid,
      wifiPassword: credentials.wifiPassword,
    }, probe);
    await upsertPairedWatchDevice(registryPath, {
      deviceId: paired.deviceId,
      sessionId: paired.sessionId,
      authKey: paired.authKey,
      enabled: true,
      canControl: true,
      pairedAt: new Date().toISOString(),
    });
    const existingListenHost = await loadBridgeRuntimeConfigFile(runtimePath)
      .then((existing) => existing.listenHost, () => null);
    const listen = selectListenHost({
      explicit: options.listenHost, existing: existingListenHost, bridgeHost, platform: process.platform,
    });
    await atomicPrivateWrite(runtimePath, `${JSON.stringify({
      version: 1,
      hostId: options.hostId,
      listenHost: listen.host,
      port: options.bridgePort,
      tlsKeyPath: keyPath,
      tlsCertPath: certPath,
      deviceRegistryPath: registryPath,
    }, null, 2)}\n`);
    process.stdout.write(`Paired ${paired.deviceId} to ${paired.bridgeUrl}\nRuntime config: ${runtimePath}\n`);
    process.stdout.write(`Bridge listens on ${listen.host} (${listen.reason}). Change it with --listen-host.\n`);
    if (!options.startBridge) return;
    // The same assembly `bridge:start` performs, rather than a bare runtime: a
    // Bridge started from pairing is the one a wearer uses first, and starting it
    // without voice, providers or window input made it look like the desktop had
    // never been configured.
    const bridge = await startConfiguredBridge(runtimePath);
    process.stdout.write(`VibeCoding Bridge is running on ${bridgeHost}:${options.bridgePort}. Press Ctrl+C to stop.\n`);
    await new Promise<void>((resolveClose) => {
      const close = () => void bridge.close().finally(resolveClose);
      process.once("SIGINT", close);
      process.once("SIGTERM", close);
    });
  } finally {
    await transport.close();
  }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entry) {
  main().catch((error) => {
    process.stderr.write(`VibeCoding pairing failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}

export const pairingCliTest = { parseArguments, selectBridgeHost, promptSetup, promptWifiUpdate };
