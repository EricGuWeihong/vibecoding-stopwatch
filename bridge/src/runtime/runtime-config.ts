import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { readPrivateFile } from "./secure-file.ts";

export interface BridgeRuntimeConfig {
  readonly hostId: string;
  readonly listenHost: string;
  readonly port: number;
  readonly tlsKey: Buffer;
  readonly tlsCert: Buffer;
  readonly deviceRegistryPath: string;
}

function required(environment: NodeJS.ProcessEnv, name: string, maxLength = 4096): string {
  const value = environment[name];
  if (!value || value.length > maxLength || /[\x00\r\n]/u.test(value)) {
    throw new Error(`Missing or invalid ${name}`);
  }
  return value;
}

function parsePort(value: string | undefined): number {
  const port = Number(value ?? "9443");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("VIBECODING_PORT must be an unprivileged TCP port");
  }
  return port;
}

/**
 * The address the HTTPS listener binds to: always an IP literal, never a name.
 *
 * A specific address (`192.0.2.10`, `fd00::10`) restricts the Bridge to the
 * one network that address belongs to, and is what pairing writes when it can
 * tell which network the Watch is on. `0.0.0.0` and `::` listen on every
 * interface and remain valid - a configuration written by an earlier version
 * carries `::` and keeps working unchanged. A host name is refused because it
 * would make the bound address depend on a resolver at start-up.
 */
export function parseListenHost(value: string | undefined): string {
  const host = value ?? "127.0.0.1";
  if (host.length > 64 || isIP(host) === 0 || host.includes("%")) {
    throw new Error("VIBECODING_LISTEN_HOST must be an IPv4 or IPv6 address literal " +
      "(a specific address, a loopback address, or 0.0.0.0 / :: for every interface)");
  }
  return host;
}

export function isWildcardListenHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

async function readPem(path: string, kind: "PRIVATE KEY" | "CERTIFICATE", privateFile: boolean): Promise<Buffer> {
  const bytes = privateFile ? await readPrivateFile(path, 64 * 1024) : await readFile(path);
  if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) throw new Error(`Invalid TLS ${kind} size`);
  const text = bytes.toString("utf8");
  if (!text.includes(`-----BEGIN ${kind}`) || !text.includes(`-----END ${kind}`)) {
    throw new Error(`Invalid TLS ${kind} PEM`);
  }
  return bytes;
}

export async function loadBridgeRuntimeConfig(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<BridgeRuntimeConfig> {
  const listenHost = parseListenHost(environment.VIBECODING_LISTEN_HOST);
  const port = parsePort(environment.VIBECODING_PORT);
  const tlsKeyPath = required(environment, "VIBECODING_TLS_KEY");
  const tlsCertPath = required(environment, "VIBECODING_TLS_CERT");
  const [tlsKey, tlsCert] = await Promise.all([
    readPem(tlsKeyPath, "PRIVATE KEY", true),
    readPem(tlsCertPath, "CERTIFICATE", false),
  ]);
  return {
    hostId: required(environment, "VIBECODING_HOST_ID", 96),
    listenHost,
    port,
    tlsKey,
    tlsCert,
    deviceRegistryPath: required(environment, "VIBECODING_DEVICE_REGISTRY"),
  };
}

/**
 * The environment `loadBridgeRuntimeConfig` takes, read from a runtime config
 * file without opening the key files yet, so startup can read the device
 * registry alongside them.
 */
export async function readBridgeRuntimeConfigFileEnvironment(path: string): Promise<NodeJS.ProcessEnv> {
  const bytes = await readFile(path);
  if (bytes.byteLength === 0 || bytes.byteLength > 16 * 1024) throw new Error("Invalid Bridge runtime config size");
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Bridge runtime config is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Bridge runtime config");
  const config = value as Record<string, unknown>;
  if (config.version !== 1 || Object.keys(config).sort().join(",") !==
      "deviceRegistryPath,hostId,listenHost,port,tlsCertPath,tlsKeyPath,version" ||
      typeof config.hostId !== "string" || typeof config.listenHost !== "string" ||
      typeof config.port !== "number" || typeof config.tlsKeyPath !== "string" ||
      typeof config.tlsCertPath !== "string" || typeof config.deviceRegistryPath !== "string") {
    throw new Error("Invalid Bridge runtime config fields");
  }
  return {
    VIBECODING_HOST_ID: config.hostId,
    VIBECODING_LISTEN_HOST: config.listenHost,
    VIBECODING_PORT: String(config.port),
    VIBECODING_TLS_KEY: config.tlsKeyPath,
    VIBECODING_TLS_CERT: config.tlsCertPath,
    VIBECODING_DEVICE_REGISTRY: config.deviceRegistryPath,
  };
}

export async function loadBridgeRuntimeConfigFile(path: string): Promise<BridgeRuntimeConfig> {
  return loadBridgeRuntimeConfig(await readBridgeRuntimeConfigFileEnvironment(path));
}
