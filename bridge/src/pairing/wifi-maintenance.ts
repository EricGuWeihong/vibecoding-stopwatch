import { createCipheriv, randomBytes } from "node:crypto";

import { deriveWatchKey, WATCH_KEY_LABELS } from "../protocol/key-derivation.ts";
import type { PairedWatchDevice } from "../runtime/device-registry.ts";
import type { PairingRequestTransport } from "./usb-transport.ts";

// /2: the payload is sealed under HKDF(authKey, "vibecoding/v2/maintenance-aead")
// instead of under the pairing key itself. The wire layout is unchanged.
const MAINTENANCE_PROTOCOL = "vibecoding-maintenance/2";
const LEGACY_MAINTENANCE_PROTOCOL = "vibecoding-maintenance/1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

interface MaintenanceInfo {
  readonly protocol: typeof MAINTENANCE_PROTOCOL;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly challenge: string;
  readonly expiresIn: number;
}

export interface WifiMaintenanceOptions {
  readonly bridgeHost: string;
  readonly bridgePort: number;
  readonly wifiSsid: string;
  readonly wifiPassword: string;
  readonly nonceForTest?: Uint8Array;
}

function parseInfo(bytes: Uint8Array): MaintenanceInfo {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error("Watch maintenance information is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid Watch maintenance information");
  const info = value as Record<string, unknown>;
  if (info.protocol === LEGACY_MAINTENANCE_PROTOCOL) {
    throw new Error(`Watch firmware speaks ${LEGACY_MAINTENANCE_PROTOCOL} but this Bridge requires ` +
      `${MAINTENANCE_PROTOCOL}. Update the Watch firmware; the existing pairing stays valid.`);
  }
  if (Object.keys(info).sort().join(",") !== "challenge,deviceId,expiresIn,protocol,sessionId" ||
      info.protocol !== MAINTENANCE_PROTOCOL ||
      typeof info.deviceId !== "string" || !/^stopwatch-[0-9a-f]{12}$/u.test(info.deviceId) ||
      typeof info.sessionId !== "string" || !/^watch-[A-Za-z0-9-]{8,155}$/u.test(info.sessionId) ||
      typeof info.challenge !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(info.challenge) ||
      !Number.isInteger(info.expiresIn) || Number(info.expiresIn) < 1 || Number(info.expiresIn) > 180) {
    throw new Error("invalid Watch maintenance information");
  }
  return info as unknown as MaintenanceInfo;
}

function validateOptions(options: WifiMaintenanceOptions): void {
  if (!/^[A-Za-z0-9.-]{1,253}$/u.test(options.bridgeHost)) throw new Error("invalid Bridge host");
  if (!Number.isInteger(options.bridgePort) || options.bridgePort < 1024 || options.bridgePort > 65535) {
    throw new Error("invalid Bridge port");
  }
  const ssidBytes = Buffer.byteLength(options.wifiSsid, "utf8");
  const passwordBytes = Buffer.byteLength(options.wifiPassword, "utf8");
  if (ssidBytes < 1 || ssidBytes > 32 ||
      (passwordBytes !== 0 && (passwordBytes < 8 || passwordBytes > 63)) ||
      /[\x00-\x1f\x7f]/u.test(options.wifiSsid) || /[\x00-\x1f\x7f]/u.test(options.wifiPassword)) {
    throw new Error("invalid Wi-Fi credential length or characters");
  }
}

async function pairedMaintenanceInfo(
  transport: PairingRequestTransport,
  devices: readonly PairedWatchDevice[],
): Promise<{ info: MaintenanceInfo; device: PairedWatchDevice }> {
  const info = parseInfo(await transport.request("maint-info", Buffer.alloc(0)));
  const device = devices.find((candidate) => candidate.enabled &&
    candidate.deviceId === info.deviceId && candidate.sessionId === info.sessionId);
  if (!device) throw new Error("This Watch is not paired to the current Bridge profile");
  if (device.authKey.byteLength !== 32) throw new Error("invalid paired Watch key");
  return { info, device };
}

/** Maintenance exposes maint-info, not the first-pairing proto-ver endpoint. */
export async function preflightPairedWatchWifi(
  transport: PairingRequestTransport,
  devices: readonly PairedWatchDevice[],
): Promise<{ deviceId: string }> {
  const { info } = await pairedMaintenanceInfo(transport, devices);
  return { deviceId: info.deviceId };
}

export async function updatePairedWatchWifi(
  transport: PairingRequestTransport,
  devices: readonly PairedWatchDevice[],
  options: WifiMaintenanceOptions,
): Promise<{ deviceId: string; bridgeUrl: string }> {
  validateOptions(options);
  const { info, device } = await pairedMaintenanceInfo(transport, devices);
  const bridgeUrl = `https://${options.bridgeHost}:${options.bridgePort}/v1/watch/exchange`;
  const plaintext = Buffer.from(JSON.stringify({
    bridgeUrl,
    wifiSsid: options.wifiSsid,
    wifiPassword: options.wifiPassword,
  }), "utf8");
  const nonce = Buffer.from(options.nonceForTest ?? randomBytes(NONCE_BYTES));
  if (nonce.byteLength !== NONCE_BYTES) throw new Error("invalid maintenance nonce");
  const aad = Buffer.from(`${MAINTENANCE_PROTOCOL}\n${info.deviceId}\n${info.sessionId}\n${info.challenge}`, "utf8");
  const key = deriveWatchKey(device.authKey, WATCH_KEY_LABELS.maintenanceAead);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  key.fill(0);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const payload = Buffer.concat([Buffer.of(1), nonce, ciphertext, cipher.getAuthTag()]);
  const response = await transport.request("maint-wifi", payload);
  let acknowledgement: unknown;
  try {
    acknowledgement = JSON.parse(response.toString("utf8"));
  } catch {
    throw new Error("Watch Wi-Fi acknowledgement is not valid JSON");
  }
  if (!acknowledgement || typeof acknowledgement !== "object" ||
      Object.keys(acknowledgement as Record<string, unknown>).join(",") !== "ok" ||
      (acknowledgement as Record<string, unknown>).ok !== true) {
    throw new Error("Watch did not commit the Wi-Fi update");
  }
  plaintext.fill(0);
  return { deviceId: info.deviceId, bridgeUrl };
}

export const wifiMaintenanceTest = { parseInfo };
