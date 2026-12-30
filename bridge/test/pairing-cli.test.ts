import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createDecipheriv } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main, pairingCliTest, selectDetectedPairingPort } from "../src/pairing/pair-cli.ts";
import type { PairingRequestTransport } from "../src/pairing/usb-transport.ts";
import { deriveWatchKey, WATCH_KEY_LABELS } from "../src/protocol/key-derivation.ts";
import { atomicPrivateWrite } from "../src/runtime/device-registry.ts";

test("pairing CLI accepts explicit no-admin macOS and Windows USB port forms", () => {
  const mac = pairingCliTest.parseArguments(["--port", "/dev/cu.usbmodem101", "--bridge-host", "192.168.1.20", "--no-start"]);
  assert.equal(mac.port, "/dev/cu.usbmodem101");
  assert.equal(mac.startBridge, false);
  assert.equal(mac.skipWifi, false);
  assert.equal(mac.updateWifi, false);
  const windows = pairingCliTest.parseArguments(["--port", "COM3", "--bridge-host", "10.0.0.5", "--host-id", "work-pc"]);
  assert.equal(windows.port, "COM3");
  assert.equal(windows.hostId, "work-pc");
  assert.ok(windows.hostDisplayName.length > 0);
});

test("pairing CLI exposes a code-free Wi-Fi maintenance mode", () => {
  const options = pairingCliTest.parseArguments(["--update-wifi", "--wifi-ssid", "Office", "--secrets-stdin"]);
  assert.equal(options.updateWifi, true);
  assert.equal(options.wifiSsid, "Office");
  assert.equal(options.username, undefined);
  assert.equal(options.secretsFromStdin, true);
});

test("Wi-Fi maintenance may prefill only the SSID for a hidden interactive password", () => {
  const options = pairingCliTest.parseArguments(["--update-wifi", "--wifi-ssid", "Example_Guest"]);
  assert.equal(options.wifiSsid, "Example_Guest");
  assert.equal(options.secretsFromStdin, false);
});

test("pairing CLI auto-detects one USB port and rejects ambiguous devices", () => {
  assert.equal(pairingCliTest.parseArguments([]).port, undefined);
  assert.equal(selectDetectedPairingPort("darwin", ["/dev/cu.usbmodem101"]), "/dev/cu.usbmodem101");
  assert.equal(selectDetectedPairingPort("win32", ["COM3"]), "COM3");
  assert.throws(() => selectDetectedPairingPort("win32", ["COM3", "COM4"]), /pass --port/);
});

test("pairing CLI rejects duplicate args and privileged Bridge ports", () => {
  assert.throws(() => pairingCliTest.parseArguments(["--port", "COM3", "--port", "COM4"]), /Duplicate/);
  assert.throws(() => pairingCliTest.parseArguments(["--port", "COM3", "--bridge-port", "443"]), /bridge-port/);
});

test("pairing CLI prefers the stable macOS local hostname across DHCP networks", () => {
  assert.equal(
    pairingCliTest.selectBridgeHost(undefined, "darwin", "example-mac.local"),
    "example-mac.local",
  );
  assert.equal(
    pairingCliTest.selectBridgeHost("192.0.2.10", "darwin", "example-mac.local"),
    "192.0.2.10",
  );
});

test("Windows pairing uses its stable discovery hostname instead of the current LAN IP", () => {
  assert.equal(pairingCliTest.selectBridgeHost(undefined, "win32", "DESKTOP-EXAMPLE"),
    "vibecoding-desktop-example.local");
  assert.equal(pairingCliTest.selectBridgeHost(undefined, "win32", "RENAMED-PC", "original-pc"),
    "vibecoding-original-pc.local");
  assert.equal(pairingCliTest.selectBridgeHost("10.0.0.5", "win32", "DESKTOP-EXAMPLE"), "10.0.0.5");
});

test("pairing CLI preflight fails before secret prompts, TLS, registry, runtime, or vibe-config", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-pairing-"));
  const requests: string[] = [];
  const transport: PairingRequestTransport = {
    async request(endpoint: string): Promise<Buffer> {
      requests.push(endpoint);
      throw new Error("Watch USB preflight failed");
    },
    async close(): Promise<void> {},
  };
  try {
    await assert.rejects(() => main([
      "--port", "COM11",
      "--bridge-host", "localhost",
      "--config-dir", directory,
    ], { openTransport: async () => transport }), /preflight failed/);
    assert.deepEqual(requests, ["proto-ver"]);
    await assert.rejects(() => access(join(directory, "bridge-key.pem")));
    await assert.rejects(() => access(join(directory, "bridge-cert.pem")));
    await assert.rejects(() => access(join(directory, "devices.json")));
    await assert.rejects(() => access(join(directory, "runtime.json")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function maintenanceFixture(directory: string): Promise<{ key: Buffer; paths: string[] }> {
  const key = Buffer.alloc(32, 0x52);
  const paths = ["runtime.json", "devices.json", "bridge-key.pem", "bridge-cert.pem"]
    .map((name) => join(directory, name));
  await Promise.all([
    atomicPrivateWrite(paths[0], JSON.stringify({
      version: 1, hostId: "original-pc", listenHost: "::", port: 9443,
      tlsKeyPath: paths[2], tlsCertPath: paths[3], deviceRegistryPath: paths[1],
    })),
    atomicPrivateWrite(paths[1], JSON.stringify({ version: 1, devices: [{
      deviceId: "stopwatch-020000000001", sessionId: "watch-12345678",
      authKey: key.toString("base64url"), enabled: true, canControl: true,
    }] })),
    atomicPrivateWrite(paths[2], "-----BEGIN PRIVATE KEY-----\nexisting-test-key-do-not-replace\n-----END PRIVATE KEY-----\n"),
    atomicPrivateWrite(paths[3], "-----BEGIN CERTIFICATE-----\nexisting-test-cert-do-not-replace\n-----END CERTIFICATE-----\n"),
  ]);
  return { key, paths };
}

test("maintenance uses its own protocol, keeps paired Windows identity and never rewrites local config", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-maintenance-cli-"));
  try {
    const { key, paths } = await maintenanceFixture(directory);
    const before = await Promise.all(paths.map((path) => readFile(path)));
    const requests: string[] = [];
    let closed = false;
    let submittedUrl = "";
    const challenge = "ABEiM0RVZneImaq7zN3u_w";
    const transport: PairingRequestTransport = {
      async request(endpoint, payload) {
        requests.push(endpoint);
        if (endpoint === "maint-info") return Buffer.from(JSON.stringify({
          protocol: "vibecoding-maintenance/2", deviceId: "stopwatch-020000000001",
          sessionId: "watch-12345678", challenge, expiresIn: 180,
        }));
        assert.equal(endpoint, "maint-wifi");
        const decipher = createDecipheriv("aes-256-gcm",
          deriveWatchKey(key, WATCH_KEY_LABELS.maintenanceAead), payload.subarray(1, 13));
        decipher.setAAD(Buffer.from(`vibecoding-maintenance/2\nstopwatch-020000000001\nwatch-12345678\n${challenge}`));
        decipher.setAuthTag(payload.subarray(-16));
        const body = JSON.parse(Buffer.concat([
          decipher.update(payload.subarray(13, -16)), decipher.final(),
        ]).toString("utf8"));
        submittedUrl = body.bridgeUrl;
        assert.equal(body.wifiSsid, "Test Network");
        assert.equal(body.wifiPassword, "test-password");
        return Buffer.from('{"ok":true}');
      },
      async close() { closed = true; },
    };
    await main(["--port", "COM11", "--config-dir", directory, "--update-wifi", "--no-start",
      "--wifi-ssid", "Test Network", "--secrets-stdin",
      ...(process.platform === "win32" ? [] : ["--bridge-host", "vibecoding-original-pc.local"]),
    ], { openTransport: async () => transport, readStandardInput: async () => "test-password\n" });
    assert.equal(submittedUrl, "https://vibecoding-original-pc.local:9443/v1/watch/exchange");
    assert.deepEqual(requests, ["maint-info", "maint-info", "maint-wifi"]);
    assert.equal(closed, true);
    const after = await Promise.all(paths.map((path) => readFile(path)));
    assert.deepEqual(after, before);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("maintenance rejects a different active computer profile before requesting Wi-Fi credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-maintenance-reject-"));
  try {
    const { paths } = await maintenanceFixture(directory);
    const before = await Promise.all(paths.map((path) => readFile(path)));
    const requests: string[] = [];
    const transport: PairingRequestTransport = {
      async request(endpoint) {
        requests.push(endpoint);
        return Buffer.from(JSON.stringify({ protocol: "vibecoding-maintenance/2",
          deviceId: "stopwatch-020000000001", sessionId: "watch-another-mac-profile",
          challenge: "ABEiM0RVZneImaq7zN3u_w", expiresIn: 180 }));
      },
      async close() {},
    };
    await assert.rejects(() => main(["--port", "COM11", "--config-dir", directory,
      "--update-wifi", "--bridge-host", "vibecoding-original-pc.local"], {
        openTransport: async () => transport,
      }), /not paired to the current Bridge profile/u);
    assert.deepEqual(requests, ["maint-info"]);
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(path))), before);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
