import { deriveWatchKey, WATCH_KEY_LABELS } from "../protocol/key-derivation.ts";

export const vibeCodingBleContract = {
  /** 2: authenticated link handshake, per-link directional record keys. */
  protocolVersion: 2,
  serviceUuid: "7d2ea28a-f7bd-485a-bd9d-92ad6ecfe93e",
  requestUuid: "7d2ea28b-f7bd-485a-bd9d-92ad6ecfe93e",
  responseUuid: "7d2ea28c-f7bd-485a-bd9d-92ad6ecfe93e",
  deviceNamePrefix: "VibeCoding-",
  /** Advertised by a Watch that has no pairing to derive a name from. */
  unpairedDeviceName: "VibeCoding",
  preferredAttMtu: 256,
  applicationFragmentHeaderBytes: 16,
  maximumMessageBytes: 64 * 1024,
  maximumRecordBytes: 64 * 1024 + 24 + 16,
  /** Largest message either side reassembles before the link is authenticated. */
  maximumHandshakeBytes: 128,
  /** The Watch drops a connection that has not authenticated within this time. */
  linkAuthenticationDeadlineMs: 15_000,
} as const;

/**
 * "Poll now", written on the response characteristic outside any exchange.
 *
 * Eight bytes, so it can never be mistaken for a response fragment (those carry
 * a 16-byte header starting "SW"). The frame itself is not sealed - it carries
 * no data and makes the Watch do nothing but send an ordinary signed snapshot
 * request - but the Watch honours it only once the link handshake has
 * completed, and only from the current connection; before that it is
 * acknowledged and ignored, and it never extends the authentication deadline.
 * Only firmware that declared the `doorbell` capability is sent it: older
 * firmware rejects an unknown frame with a GATT error.
 */
export function bleDoorbellFrame(): Uint8Array {
  return Uint8Array.from([0x56, 0x43, 0x44, 0x42, 0x01, 0x00, 0x00, 0x00]);
}

/**
 * The name the paired Watch advertises: the prefix plus three bytes of
 * HKDF(authKey, "vibecoding/v2/ble-adv-name") in upper-case hex.
 *
 * It used to be the last three bytes of the Wi-Fi MAC, which named the
 * hardware to anyone in radio range and never changed. The derived tag says
 * nothing about the device, differs per pairing, and changes when the Watch is
 * paired again. It is still a stable pseudonym for one pairing, and it is only
 * a hint for discovery: the link handshake, not the name, proves the peer.
 */
export function expectedBleDeviceName(authKey: Uint8Array): string {
  const derived = deriveWatchKey(authKey, WATCH_KEY_LABELS.bleAdvertisedName);
  const tag = derived.subarray(0, 3).toString("hex").toUpperCase();
  derived.fill(0);
  return `${vibeCodingBleContract.deviceNamePrefix}${tag}`;
}

/**
 * The MAC-derived name advertised by firmware older than BLE protocol 2. Kept
 * only so diagnostics can say "this Watch needs a firmware update" instead of
 * "no Watch found"; nothing connects by this name any more.
 */
export function legacyBleDeviceName(deviceId: string): string {
  const match = /^stopwatch-([0-9a-f]{12})$/u.exec(deviceId);
  if (!match) throw new Error("Invalid paired Watch device id");
  return `${vibeCodingBleContract.deviceNamePrefix}${match[1].slice(-6).toUpperCase()}`;
}
