import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { bridgeDoctorTest, runBridgeDoctor } from "../src/runtime/doctor.ts";
import { atomicPrivateWrite } from "../src/runtime/device-registry.ts";
import { writeBridgeHealthFile } from "../src/runtime/bridge-health.ts";

test("Bridge doctor does not project static configuration as a running or connected Bridge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-"));
  const keyPath = join(directory, "bridge-key.pem");
  const certPath = join(directory, "bridge-cert.pem");
  const devicesPath = join(directory, "devices.json");
  await atomicPrivateWrite(keyPath, "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n");
  await atomicPrivateWrite(certPath, "-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----\n");
  await atomicPrivateWrite(devicesPath, JSON.stringify({ version: 1, devices: [{
    deviceId: "watch-1", sessionId: "session-1", authKey: "a".repeat(43), enabled: true, canControl: true,
  }] }));
  await atomicPrivateWrite(join(directory, "runtime.json"), JSON.stringify({
    version: 1, hostId: "mac-1", listenHost: "0.0.0.0", port: 9443,
    tlsKeyPath: keyPath, tlsCertPath: certPath, deviceRegistryPath: devicesPath,
  }));

  const report = await runBridgeDoctor({
    configDirectory: directory, targetPlatform: "darwin", nodeVersion: "24.7.0",
    findUsbPorts: async () => ["/dev/cu.usbmodem1"],
  });
  assert.equal(report.configurationReady, true);
  assert.equal(report.bridgeReady, false);
  assert.equal(report.linkConnected, false);
  assert.equal(report.runtime.status, "ready");
  assert.equal(report.watch.status, "ready");
  assert.equal(report.health.status, "missing");
  assert.equal(report.process.status, "missing");
  assert.equal(report.listener.status, "missing");
  assert.equal(report.bleGatt.status, "missing");
  assert.equal(report.authentication.status, "missing");
  assert.equal(report.snapshot.status, "missing");
  assert.equal(report.voice.status, "missing");
  assert.equal(report.claudeHook.status, "missing");
  assert.equal(report.ble.status, "missing");
  assert.equal(report.usb.status, "ready");
  assert.doesNotMatch(JSON.stringify(report), /secret|a{20}/u);
});

test("Bridge doctor separates fresh runtime, listener, GATT, authentication, and snapshot evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-health-"));
  const keyPath = join(directory, "bridge-key.pem");
  const certPath = join(directory, "bridge-cert.pem");
  const devicesPath = join(directory, "devices.json");
  await atomicPrivateWrite(keyPath, "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n");
  await atomicPrivateWrite(certPath, "-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----\n");
  await atomicPrivateWrite(devicesPath, JSON.stringify({ version: 1, devices: [{
    deviceId: "watch-1", sessionId: "session-1", authKey: "a".repeat(43), enabled: true, canControl: true,
  }] }));
  await atomicPrivateWrite(join(directory, "runtime.json"), JSON.stringify({
    version: 1, hostId: "windows-1", listenHost: "0.0.0.0", port: 9443,
    tlsKeyPath: keyPath, tlsCertPath: certPath, deviceRegistryPath: devicesPath,
  }));
  const now = new Date("2026-09-15T08:00:10.000Z");
  await writeBridgeHealthFile(join(directory, "bridge-health.json"), {
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "succeeded", observedAt: "2026-09-15T08:00:05.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T08:00:04.000Z" },
  }, { now: () => now });

  const report = await runBridgeDoctor({
    configDirectory: directory, targetPlatform: "win32", nodeVersion: "24.7.0",
    findUsbPorts: async () => [], now: () => now,
  });
  assert.equal(report.configurationReady, true);
  assert.equal(report.bridgeReady, true);
  assert.equal(report.linkConnected, true);
  assert.equal(report.snapshotFresh, true);
  assert.equal(report.health.status, "ready");
  assert.equal(report.process.status, "ready");
  assert.equal(report.listener.status, "ready");
  assert.equal(report.bleGatt.status, "ready");
  assert.equal(report.authentication.status, "ready");
  assert.equal(report.snapshot.status, "ready");
  assert.doesNotMatch(JSON.stringify(report), /secret|session-1|a{20}/u);
});

test("Bridge doctor refuses stale runtime health even when every recorded layer says ready", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-stale-health-"));
  const healthPath = join(directory, "bridge-health.json");
  await writeFile(healthPath, JSON.stringify({
    version: 1,
    updatedAt: "2026-09-15T07:59:00.000Z",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "succeeded", observedAt: "2026-09-15T07:58:59.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T07:58:59.000Z" },
  }));
  const report = await runBridgeDoctor({
    configDirectory: directory, healthPath, targetPlatform: "win32", nodeVersion: "24.7.0",
    findUsbPorts: async () => [], now: () => new Date("2026-09-15T08:00:10.000Z"),
  });
  assert.equal(report.bridgeReady, false);
  assert.equal(report.linkConnected, false);
  assert.equal(report.snapshotFresh, false);
  assert.equal(report.health.status, "stale");
  assert.equal(report.process.status, "stale");
  assert.equal(report.listener.status, "stale");
  assert.equal(report.bleGatt.status, "stale");
  assert.equal(report.authentication.status, "stale");
  assert.equal(report.snapshot.status, "stale");
});

test("Bridge doctor rejects malformed health without projecting its contents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-invalid-health-"));
  const healthPath = join(directory, "bridge-health.json");
  await writeFile(healthPath, JSON.stringify({
    version: 1,
    updatedAt: "2026-09-15T08:00:09.000Z",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "none", observedAt: null },
    snapshot: { lastPublishedAt: null },
    transcript: "must never be projected",
  }));
  const report = await runBridgeDoctor({
    configDirectory: directory, healthPath, targetPlatform: "win32", nodeVersion: "24.7.0",
    findUsbPorts: async () => [], now: () => new Date("2026-09-15T08:00:10.000Z"),
  });
  assert.equal(report.bridgeReady, false);
  assert.equal(report.linkConnected, false);
  assert.equal(report.health.status, "invalid");
  assert.doesNotMatch(JSON.stringify(report), /must never be projected/u);
});

test("Bridge doctor keeps process, listener, GATT, and rejected authentication independent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-layered-health-"));
  const healthPath = join(directory, "bridge-health.json");
  await writeFile(healthPath, JSON.stringify({
    version: 1,
    updatedAt: "2026-09-15T08:00:09.000Z",
    bridge: { process: "starting", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "rejected", observedAt: "2026-09-15T08:00:08.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T08:00:07.000Z" },
  }));
  const report = await runBridgeDoctor({
    configDirectory: directory, healthPath, targetPlatform: "win32", nodeVersion: "24.7.0",
    findUsbPorts: async () => [], now: () => new Date("2026-09-15T08:00:10.000Z"),
  });
  assert.equal(report.process.status, "not_ready");
  assert.equal(report.listener.status, "ready");
  assert.equal(report.bleGatt.status, "ready");
  assert.equal(report.authentication.status, "not_ready");
  assert.equal(report.bridgeReady, false);
  assert.equal(report.linkConnected, false);
});

test("Bridge doctor reports a lost GATT link after a recent successful exchange", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-lost-gatt-"));
  const healthPath = join(directory, "bridge-health.json");
  await writeFile(healthPath, JSON.stringify({
    version: 1,
    updatedAt: "2026-09-15T08:00:09.000Z",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "not_ready" },
    authentication: { result: "succeeded", observedAt: "2026-09-15T08:00:08.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T08:00:07.000Z" },
  }));
  const report = await runBridgeDoctor({
    configDirectory: directory, healthPath, targetPlatform: "win32", nodeVersion: "24.7.0",
    findUsbPorts: async () => [], now: () => new Date("2026-09-15T08:00:10.000Z"),
  });
  assert.equal(report.process.status, "ready");
  assert.equal(report.listener.status, "ready");
  assert.equal(report.bleGatt.status, "not_ready");
  assert.equal(report.authentication.status, "ready");
  assert.equal(report.snapshot.status, "ready");
  assert.equal(report.linkConnected, false);
});

test("Bridge doctor reports an unconfigured BLE helper as Wi-Fi only, not as a failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-wifi-only-"));
  const healthPath = join(directory, "bridge-health.json");
  await writeFile(healthPath, JSON.stringify({
    version: 1,
    updatedAt: "2026-09-15T08:00:09.000Z",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "disabled" },
    authentication: { result: "none", observedAt: null },
    snapshot: { lastPublishedAt: "2026-09-15T08:00:07.000Z" },
  }));
  const report = await runBridgeDoctor({
    configDirectory: directory, healthPath, targetPlatform: "win32", nodeVersion: "24.7.0",
    findUsbPorts: async () => [], now: () => new Date("2026-09-15T08:00:10.000Z"),
  });
  assert.deepEqual(report.ble, { status: "missing", detail: "not configured (Wi-Fi only)" });
  assert.deepEqual(report.bleGatt, { status: "missing", detail: "not configured (Wi-Fi only)" });
  assert.equal(report.process.status, "ready");
  assert.equal(report.listener.status, "ready");
});

test("Bridge doctor distinguishes invalid core config from optional missing capabilities", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-bad-"));
  await writeFile(join(directory, "runtime.json"), "{}", { mode: 0o600 });
  const report = await runBridgeDoctor({
    configDirectory: directory, targetPlatform: "win32", nodeVersion: "22.0.0",
    findUsbPorts: async () => [],
  });
  assert.equal(report.bridgeReady, false);
  assert.equal(report.node.status, "invalid");
  assert.equal(report.runtime.status, "invalid");
  assert.equal(report.watch.status, "missing");
  assert.equal(report.usb.status, "missing");
});

test("Bridge doctor validates a complete environment-only Bailian profile without exposing it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-doctor-env-"));
  const report = await runBridgeDoctor({
    configDirectory: directory, targetPlatform: "darwin", nodeVersion: "24.7.0",
    findUsbPorts: async () => [],
    environment: {
      VIBECODING_VOICE_ENABLE: "true", DASHSCOPE_WORKSPACE_ID: "private-workspace",
      DASHSCOPE_REGION: "cn-beijing", DASHSCOPE_API_KEY: "never-print-this-secret",
      VIBECODING_REFINER_MODEL: "qwen-plus",
    },
  });
  assert.equal(report.voice.status, "ready");
  assert.equal(report.voice.detail, "Bailian ASR profile is valid (environment)");
  assert.doesNotMatch(JSON.stringify(report), /private-workspace|never-print/u);
});

test("Bridge doctor arguments reject ambiguous or unknown input", () => {
  assert.deepEqual(bridgeDoctorTest.parseArguments(["--json", "--config-dir", "./config"]), {
    json: true, configDirectory: resolve("config"),
  });
  assert.throws(() => bridgeDoctorTest.parseArguments(["--config-dir"]), /Usage/u);
  assert.throws(() => bridgeDoctorTest.parseArguments(["--unknown"]), /Usage/u);
});
