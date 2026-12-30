import assert from "node:assert/strict";
import test from "node:test";

import { pairWatch, probeWatchPairing } from "../src/pairing/pair-watch.ts";
import { security2TestEncoding } from "../src/pairing/security2.ts";
import type { PairingRequestTransport } from "../src/pairing/usb-transport.ts";

const DEVICE_PUBLIC_KEY = Buffer.from([
  "8a9217f32c607174bff4ef29ac074c267c63194a51c2632bacfaeb40a742e3783cb46283ae5efdd728cad230c4924ce2b909ef0b5e950c0f521c730c0a71d546",
  "dee9f9160e9fec3ecb288ded27aead4575c8bca68e49ada7c0781a23c88750cfb637d92dc047f51c346d61ef660f90707eb8b9819939c265bd4b2c8671e0cd8",
  "6fa0c1c02a86e793df926e5a33b664530169cf0b6fa8a2227c551342b70adf16b4c2ec8b6428306111fa1fd490829d959e9fb2df638deee5ac4c6c6dd8ac81",
  "ea38fa4c644282e4f487646eaef10542b533b6bf73d763b2cf962e5336fcbffbc709afa824dd269e91f00db5cdb6631db321a51e90591c9e0448b792a33d732",
  "c1d1ce14625a0c54a053313d2ab007a536b5c98c99d02bb14483aff0b603814da59412e54fc91b6713a6842068c91cf321f446b9162e9ac403467e770d5e0d",
  "5fca36e296618512da4f539ecc8368d3bd080c8ab311faeb1bf0547869dc31d12f488372c820bdab60d4cc973adcdf306ba4fb9999fb79b32917c9dfc7e1f5a1680e95",
].join(""), "hex");
const SALT = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const DEVICE_PROOF = Buffer.from("d5423be8b7e00cf28a555daab0b40b08a6b6fbc5fa100f2a706b4969bc8def52e6b7c92c5a664b5478ed140b8b68a2d20e14d61c6f20b215947f9f644c587ab9", "hex");

class ScriptedPairingTransport implements PairingRequestTransport {
  readonly requests: { endpoint: string; payload: Buffer }[] = [];

  async request(endpoint: string, payload: Uint8Array): Promise<Buffer> {
    this.requests.push({ endpoint, payload: Buffer.from(payload) });
    if (this.requests.length === 1) return Buffer.from('{"protocol":"vibecoding-pairing/2","security":2,"securityPatch":1,"hardwareId":"stopwatch-020000000001"}');
    if (this.requests.length === 2) return security2TestEncoding.encodeResponse0(DEVICE_PUBLIC_KEY, SALT);
    if (this.requests.length === 3) return security2TestEncoding.encodeResponse1(DEVICE_PROOF, Buffer.from("010203040506070800000001", "hex"));
    return Buffer.from("9a943fe52f69277f054292a6f1f43400d932e6d7ccb1ea34d9f306", "hex");
  }

  async close(): Promise<void> {}
}

test("pairWatch performs version, Security2 and encrypted config in strict order", async () => {
  const transport = new ScriptedPairingTransport();
  const result = await pairWatch(transport, {
    username: "vibe-123456",
    shortCode: "654321",
    bridgeHost: "192.168.1.20",
    bridgePort: 9443,
    hostId: "personal-mac",
    hostDisplayName: "EXAMPLE MAC",
    certificatePem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n",
    ephemeralSecretForTest: Buffer.from("80112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex"),
    authKeyForTest: Buffer.alloc(32, 0x44),
    sessionIdForTest: "watch-12345678",
    wifiSsid: "Office-WiFi",
    wifiPassword: "correct horse battery staple",
  });
  assert.deepEqual(transport.requests.map((request) => request.endpoint), ["proto-ver", "prov-session", "prov-session", "vibe-config"]);
  assert.equal(transport.requests[3].payload.includes(Buffer.from("192.168.1.20")), false);
  assert.equal(transport.requests[3].payload.includes(Buffer.alloc(32, 0x44).toString("hex")), false);
  assert.equal(transport.requests[3].payload.includes(Buffer.from("correct horse battery staple")), false);
  assert.equal(result.deviceId, "stopwatch-020000000001");
  assert.equal(result.bridgeUrl, "https://192.168.1.20:9443/v1/watch/exchange");
});

test("pairWatch rejects incomplete or invalid Wi-Fi credentials before USB I/O", async () => {
  let called = false;
  const transport: PairingRequestTransport = {
    request: async () => { called = true; return Buffer.alloc(0); },
    close: async () => {},
  };
  const base = {
    username: "vibe-123456", shortCode: "654321", bridgeHost: "localhost", bridgePort: 9443,
    hostId: "personal-mac", hostDisplayName: "EXAMPLE MAC",
    certificatePem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n",
  };
  await assert.rejects(() => pairWatch(transport, { ...base, wifiSsid: "WiFi" }), /together/);
  await assert.rejects(() => pairWatch(transport, { ...base, wifiSsid: "WiFi", wifiPassword: "short" }), /credential/);
  assert.equal(called, false);
});

test("pairWatch rejects protocol downgrade before sending credentials", async () => {
  const transport: PairingRequestTransport = {
    request: async () => Buffer.from('{"protocol":"vibecoding-pairing/2","security":0,"securityPatch":0,"hardwareId":"stopwatch-020000000001"}'),
    close: async () => {},
  };
  await assert.rejects(() => pairWatch(transport, {
    username: "vibe-123456", shortCode: "654321", bridgeHost: "localhost", bridgePort: 9443,
    hostId: "personal-mac", hostDisplayName: "EXAMPLE MAC",
    certificatePem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n",
  }), /unsupported/);
});

test("pairWatch reuses an already verified probe without issuing proto-ver twice", async () => {
  const transport = new ScriptedPairingTransport();
  const probe = await probeWatchPairing(transport);
  await pairWatch(transport, {
    username: "vibe-123456",
    shortCode: "654321",
    bridgeHost: "localhost",
    bridgePort: 9443,
    hostId: "work-pc",
    hostDisplayName: "WORK PC",
    certificatePem: "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n",
    ephemeralSecretForTest: Buffer.from("80112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex"),
    authKeyForTest: Buffer.alloc(32, 0x44),
    sessionIdForTest: "watch-12345678",
  }, probe);
  assert.deepEqual(transport.requests.map((request) => request.endpoint), ["proto-ver", "prov-session", "prov-session", "vibe-config"]);
});
