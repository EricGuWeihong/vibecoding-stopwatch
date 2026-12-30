import { randomBytes, randomUUID } from "node:crypto";

import { EspressifSecurity2Client } from "./security2.ts";
import type { PairingRequestTransport } from "./usb-transport.ts";

const PAIRING_PROTOCOL = "vibecoding-pairing/2";

interface PairingDeviceInfo {
  protocol: typeof PAIRING_PROTOCOL;
  security: 2;
  securityPatch: 1;
  hardwareId: string;
}

export interface PairWatchOptions {
  readonly username: string;
  readonly shortCode: string;
  readonly bridgeHost: string;
  readonly bridgePort: number;
  readonly hostId: string;
  readonly hostDisplayName: string;
  readonly certificatePem: string;
  readonly pollIntervalMs?: number;
  readonly ephemeralSecretForTest?: Uint8Array;
  readonly authKeyForTest?: Uint8Array;
  readonly sessionIdForTest?: string;
  readonly wifiSsid?: string;
  readonly wifiPassword?: string;
}

export interface PairWatchResult {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly authKey: Buffer;
  readonly bridgeUrl: string;
}

export interface PairingProbe {
  readonly deviceId: string;
}

function parseDeviceInfo(input: Uint8Array): PairingDeviceInfo {
  if (input.byteLength === 0 || input.byteLength > 512) throw new Error("invalid Watch pairing version response");
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(input).toString("utf8"));
  } catch {
    throw new Error("Watch pairing version is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid Watch pairing version");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "hardwareId,protocol,security,securityPatch" ||
      record.protocol !== PAIRING_PROTOCOL || record.security !== 2 || record.securityPatch !== 1 ||
      typeof record.hardwareId !== "string" || !/^stopwatch-[0-9a-f]{12}$/u.test(record.hardwareId)) {
    throw new Error("unsupported Watch pairing protocol");
  }
  return record as unknown as PairingDeviceInfo;
}

function validateOptions(options: PairWatchOptions): void {
  if (!/^vibe-[0-9a-f]{6}$/u.test(options.username)) throw new Error("invalid Watch pairing username");
  if (!/^\d{6}$/u.test(options.shortCode)) throw new Error("invalid Watch one-time code");
  if (!/^[A-Za-z0-9.-]{1,253}$/u.test(options.bridgeHost)) throw new Error("invalid Bridge host");
  if (!Number.isInteger(options.bridgePort) || options.bridgePort < 1024 || options.bridgePort > 65535) {
    throw new Error("invalid Bridge port");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(options.hostId)) throw new Error("invalid Bridge host ID");
  if (!options.hostDisplayName || Buffer.byteLength(options.hostDisplayName, "utf8") > 64 ||
      /[\x00-\x1f\x7f]/u.test(options.hostDisplayName)) throw new Error("invalid Bridge host display name");
  if (!options.certificatePem.includes("-----BEGIN CERTIFICATE-----") || options.certificatePem.length > 4096) {
    throw new Error("invalid Bridge certificate");
  }
  if ((options.wifiSsid === undefined) !== (options.wifiPassword === undefined)) {
    throw new Error("Wi-Fi SSID and password must be supplied together");
  }
  if (options.wifiSsid !== undefined) {
    const ssidBytes = Buffer.byteLength(options.wifiSsid, "utf8");
    const passwordBytes = Buffer.byteLength(options.wifiPassword ?? "", "utf8");
    if (ssidBytes < 1 || ssidBytes > 32 ||
        (passwordBytes !== 0 && (passwordBytes < 8 || passwordBytes > 63)) ||
        /[\x00-\x1f\x7f]/u.test(options.wifiSsid) || /[\x00-\x1f\x7f]/u.test(options.wifiPassword ?? "")) {
      throw new Error("invalid Wi-Fi credential length or characters");
    }
  }
}

export async function pairWatch(
  transport: PairingRequestTransport,
  options: PairWatchOptions,
  probe?: PairingProbe,
): Promise<PairWatchResult> {
  validateOptions(options);
  const device = probe ?? await probeWatchPairing(transport);
  const security = new EspressifSecurity2Client(
    options.username,
    options.shortCode,
    options.ephemeralSecretForTest,
  );
  const response0 = await transport.request("prov-session", security.createCommand0());
  const response1 = await transport.request("prov-session", security.processResponse0(response0));
  security.processResponse1(response1);

  const authKey = options.authKeyForTest ? Buffer.from(options.authKeyForTest) : randomBytes(32);
  if (authKey.byteLength !== 32 || authKey.every((byte) => byte === 0)) throw new Error("invalid generated auth key");
  const sessionId = options.sessionIdForTest ?? `watch-${randomUUID()}`;
  if (!/^watch-[A-Za-z0-9-]{8,155}$/u.test(sessionId)) throw new Error("invalid generated Watch session ID");
  const bridgeUrl = `https://${options.bridgeHost}:${options.bridgePort}/v1/watch/exchange`;
  const configValue: Record<string, unknown> = {
    protocol: PAIRING_PROTOCOL,
    bridgeUrl,
    deviceId: device.deviceId,
    sessionId,
    pollIntervalMs: options.pollIntervalMs ?? 5000,
    hostId: options.hostId,
    hostDisplayName: options.hostDisplayName,
    caPem: options.certificatePem,
    authKey: authKey.toString("hex"),
  };
  if (options.wifiSsid !== undefined) {
    configValue.wifiSsid = options.wifiSsid;
    configValue.wifiPassword = options.wifiPassword;
  }
  const config = Buffer.from(JSON.stringify(configValue), "utf8");
  const encryptedResponse = await transport.request("vibe-config", security.encrypt(config));
  let acknowledgement: unknown;
  try {
    acknowledgement = JSON.parse(security.decrypt(encryptedResponse).toString("utf8"));
  } catch {
    throw new Error("Watch pairing acknowledgement was not authenticated JSON");
  }
  if (!acknowledgement || typeof acknowledgement !== "object" ||
      (acknowledgement as Record<string, unknown>).ok !== true ||
      Object.keys(acknowledgement as Record<string, unknown>).join(",") !== "ok") {
    throw new Error("Watch did not commit the Bridge configuration");
  }
  return { deviceId: device.deviceId, sessionId, authKey, bridgeUrl };
}

export async function probeWatchPairing(transport: PairingRequestTransport): Promise<PairingProbe> {
  return { deviceId: parseDeviceInfo(await transport.request("proto-ver", Buffer.alloc(0))).hardwareId };
}
