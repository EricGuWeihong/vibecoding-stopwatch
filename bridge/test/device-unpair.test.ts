import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBridgeEnvelope, encodeBridgeEnvelope } from "../src/protocol/bridge-envelope.ts";
import {
  atomicPrivateWrite,
  LiveWatchDeviceRegistry,
  loadWatchDeviceRegistry,
  parseWatchDeviceRegistry,
  removePairedWatchDevices,
  upsertPairedWatchDevice,
  type WatchDeviceRegistry,
} from "../src/runtime/device-registry.ts";
import { describePairedDevice, devicesCliTest, main as devicesCli } from "../src/runtime/devices-cli.ts";
import { WatchExchangeService } from "../src/service/watch-exchange-service.ts";

const KEY_A = new Uint8Array(32).fill(0x11);
const KEY_B = new Uint8Array(32).fill(0x22);
const DEVICE_A = { deviceId: "stopwatch-020000000001", sessionId: "watch-session-a", authKey: KEY_A,
  enabled: true, canControl: true, pairedAt: "2026-08-11T12:00:00.000Z" };
const DEVICE_B = { deviceId: "stopwatch-020000000002", sessionId: "watch-session-b", authKey: KEY_B,
  enabled: true, canControl: false };

function registryOf(...devices: Array<typeof DEVICE_A | typeof DEVICE_B>): WatchDeviceRegistry {
  return { version: 1, devices };
}

function hello(sessionId: string, key: Uint8Array, sequence: number): Uint8Array {
  return encodeBridgeEnvelope(createBridgeEnvelope({
    messageType: "hello", requestId: `req-${sequence}`, sessionId, sequence, leaseEpoch: 11,
    timestamp: "2026-08-14T13:00:00.000Z", payload: { watchNonce: "AAECAwQFBgcICQoLDA0ODw" },
  }, key));
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-unpair-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("the registry keeps an optional pairing time and still reads entries without one", () => {
  const parsed = parseWatchDeviceRegistry({ version: 1, devices: [
    { deviceId: "stopwatch-020000000001", sessionId: "watch-session-a",
      authKey: Buffer.from(KEY_A).toString("base64url"), enabled: true, canControl: true,
      pairedAt: "2026-08-11T12:00:00.000Z" },
    { deviceId: "stopwatch-020000000002", sessionId: "watch-session-b",
      authKey: Buffer.from(KEY_B).toString("base64url"), enabled: true, canControl: false },
  ] });
  assert.equal(parsed.devices[0]?.pairedAt, "2026-08-11T12:00:00.000Z");
  assert.equal("pairedAt" in parsed.devices[1]!, false);
  assert.throws(() => parseWatchDeviceRegistry({ version: 1, devices: [
    { deviceId: "d", sessionId: "s", authKey: Buffer.from(KEY_A).toString("base64url"), enabled: true,
      canControl: true, pairedAt: "yesterday\nforged line" },
  ] }), /pairedAt/u);
});

test("the device list names each Watch without printing its key or session id", () => {
  const line = describePairedDevice(DEVICE_A);
  assert.match(line, /^stopwatch-020000000001 {2}controller {2}enabled {2}paired 2026-08-11T12:00:00\.000Z$/u);
  assert.equal(line.includes(Buffer.from(KEY_A).toString("base64url")), false);
  assert.equal(line.includes("watch-session-a"), false);
  assert.match(describePairedDevice(DEVICE_B), /viewer {2}enabled {2}paired \(time not recorded\)$/u);
});

test("the unpair command requires exactly one of --device and --all", () => {
  assert.deepEqual(devicesCliTest.parseArguments(["unpair", "--all"]).selector, { all: true });
  assert.deepEqual(devicesCliTest.parseArguments(["unpair", "--device", "stopwatch-020000000001"]).selector,
    { deviceId: "stopwatch-020000000001" });
  assert.throws(() => devicesCliTest.parseArguments(["unpair"]), /exactly one/u);
  assert.throws(() => devicesCliTest.parseArguments(["unpair", "--all", "--device", "x"]), /exactly one/u);
  assert.throws(() => devicesCliTest.parseArguments(["list", "--all"]), /Invalid argument/u);
  assert.throws(() => devicesCliTest.parseArguments(["remove"]), /list or unpair/u);
});

test("bridge:devices and bridge:unpair list and revoke paired Watches on disk", async () => {
  await withDirectory(async (directory) => {
    const registryPath = join(directory, "devices.json");
    const output: string[] = [];
    const write = (text: string): void => { output.push(text); };
    await devicesCli(["list", "--config-dir", directory], write);
    assert.deepEqual(output, ["No paired Watch.\n"]);

    await upsertPairedWatchDevice(registryPath, DEVICE_B);
    await upsertPairedWatchDevice(registryPath, DEVICE_A);
    output.length = 0;
    await devicesCli(["list", "--config-dir", directory], write);
    const listed = output.join("");
    assert.match(listed, /stopwatch-020000000001 {2}controller/u);
    assert.match(listed, /stopwatch-020000000002 {2}viewer/u);
    for (const secret of [KEY_A, KEY_B]) {
      assert.equal(listed.includes(Buffer.from(secret).toString("base64url")), false);
    }

    output.length = 0;
    await devicesCli(["unpair", "--device", "stopwatch-020000000002", "--config-dir", directory], write);
    assert.match(output.join(""), /Unpaired stopwatch-020000000002/u);
    assert.deepEqual((await loadWatchDeviceRegistry(registryPath)).devices.map((device) => device.deviceId),
      ["stopwatch-020000000001"]);
    await assert.rejects(devicesCli(["unpair", "--device", "stopwatch-020000000002", "--config-dir", directory], write),
      /No paired Watch has that device id/u);

    await devicesCli(["unpair", "--all", "--config-dir", directory], write);
    assert.deepEqual((await loadWatchDeviceRegistry(registryPath)).devices, []);
    // The revoked key is gone from the file, not merely disabled.
    assert.equal((await readFile(registryPath, "utf8")).includes(Buffer.from(KEY_A).toString("base64url")), false);
    await assert.rejects(devicesCli(["unpair", "--all", "--config-dir", directory], write), /No paired Watch to remove/u);
  });
});

test("a running Bridge refuses an unpaired Watch on its next exchange, without restarting", async () => {
  await withDirectory(async (directory) => {
    const registryPath = join(directory, "devices.json");
    await upsertPairedWatchDevice(registryPath, DEVICE_B);
    await upsertPairedWatchDevice(registryPath, DEVICE_A);
    const changes: Array<{ authorised: number; reason: string }> = [];
    const live = await LiveWatchDeviceRegistry.open(registryPath, { onChange: (event) => changes.push(event) });
    const rejections: string[] = [];
    const service = new WatchExchangeService({
      resolveAuthKey: (sessionId) => live.resolveAuthKey(sessionId),
      loadSnapshot: () => { throw new Error("unused"); },
      onExchangeRejected: (event) => rejections.push(event.reason),
    });
    await service.exchange(hello("watch-session-a", KEY_A, 1));
    await service.exchange(hello("watch-session-b", KEY_B, 1));
    assert.equal(live.canControl("watch-session-a"), true);

    await devicesCli(["unpair", "--device", "stopwatch-020000000001", "--config-dir", directory], () => undefined);
    await assert.rejects(service.exchange(hello("watch-session-a", KEY_A, 2)), /not paired/u);
    assert.deepEqual(rejections, ["unpaired_session"]);
    assert.equal(live.canControl("watch-session-a"), false);
    // The other Watch is untouched.
    await service.exchange(hello("watch-session-b", KEY_B, 2));
    assert.deepEqual(changes, [{ authorised: 1, reason: "updated" }]);

    await devicesCli(["unpair", "--all", "--config-dir", directory], () => undefined);
    await assert.rejects(service.exchange(hello("watch-session-b", KEY_B, 3)), /not paired/u);
  });
});

/** A registry held in memory, with a file identity the test advances by hand. */
function memoryRegistry(initial: WatchDeviceRegistry) {
  const state: { registry: WatchDeviceRegistry | Error | null; version: number; loads: number } =
    { registry: initial, version: 1, loads: 0 };
  return {
    state,
    options: {
      signature: async () => state.registry === null ? null : { mtimeMs: state.version, size: 1, ino: 1 },
      load: async () => {
        state.loads += 1;
        if (state.registry instanceof Error) throw state.registry;
        if (state.registry === null) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return state.registry;
      },
    },
    replace(next: WatchDeviceRegistry | Error | null): void { state.registry = next; state.version += 1; },
  };
}

test("an unchanged registry file is not read again", async () => {
  const memory = memoryRegistry(registryOf(DEVICE_A));
  const live = await LiveWatchDeviceRegistry.open("devices.json", memory.options);
  for (let index = 0; index < 50; index += 1) assert.ok(await live.resolveAuthKey("watch-session-a"));
  assert.equal(memory.state.loads, 1);
});

test("a reload can only narrow access: disabling and demotion apply, additions and new keys wait for a restart", async () => {
  const memory = memoryRegistry(registryOf(DEVICE_A, DEVICE_B));
  const live = await LiveWatchDeviceRegistry.open("devices.json", memory.options);

  memory.replace(registryOf({ ...DEVICE_A, canControl: false }, { ...DEVICE_B, enabled: false }));
  assert.ok(await live.resolveAuthKey("watch-session-a"));
  assert.equal(live.canControl("watch-session-a"), false);
  assert.equal(await live.resolveAuthKey("watch-session-b"), null);

  // Re-enabled and promoted on disk: neither was true when the Bridge started
  // for B, so B regains only what it had - enabled, not control.
  memory.replace(registryOf(DEVICE_A, { ...DEVICE_B, canControl: true }));
  assert.ok(await live.resolveAuthKey("watch-session-b"));
  assert.equal(live.canControl("watch-session-a"), true);
  assert.equal(live.canControl("watch-session-b"), false);

  // A Watch paired, or re-keyed, while the Bridge runs is not accepted yet.
  const added = { deviceId: "stopwatch-020000000003", sessionId: "watch-session-c",
    authKey: new Uint8Array(32).fill(0x33), enabled: true, canControl: false };
  memory.replace(registryOf({ ...DEVICE_A, authKey: new Uint8Array(32).fill(0x44) }, DEVICE_B, added));
  assert.equal(await live.resolveAuthKey("watch-session-a"), null);
  assert.equal(await live.resolveAuthKey("watch-session-c"), null);
  assert.ok(await live.resolveAuthKey("watch-session-b"));
});

test("a missing, unreadable or malformed registry authorises nobody until it is fixed", async () => {
  const memory = memoryRegistry(registryOf(DEVICE_A));
  const reasons: string[] = [];
  const live = await LiveWatchDeviceRegistry.open("devices.json",
    { ...memory.options, onChange: (event) => reasons.push(event.reason) });
  memory.replace(new Error("Sensitive file ACL is not private"));
  assert.equal(await live.resolveAuthKey("watch-session-a"), null);
  // The failed read is not retried on every exchange.
  const loadsAfterFailure = memory.state.loads;
  assert.equal(await live.resolveAuthKey("watch-session-a"), null);
  assert.equal(memory.state.loads, loadsAfterFailure);
  memory.replace(null);
  assert.equal(await live.resolveAuthKey("watch-session-a"), null);
  memory.replace(registryOf(DEVICE_A));
  assert.ok(await live.resolveAuthKey("watch-session-a"));
  assert.deepEqual(reasons, ["invalid", "missing", "updated"]);
});

test("the unpair and devices commands are published as package scripts", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as
    { scripts: Record<string, string>; packageManager?: string };
  assert.equal(manifest.scripts["bridge:devices"], "node bridge/src/runtime/devices-cli.ts list");
  assert.equal(manifest.scripts["bridge:unpair"], "node bridge/src/runtime/devices-cli.ts unpair");
  assert.match(manifest.packageManager ?? "", /^pnpm@\d+\.\d+\.\d+$/u);
});

test("removing from a registry file leaves it private and well formed", async () => {
  await withDirectory(async (directory) => {
    const registryPath = join(directory, "devices.json");
    await atomicPrivateWrite(registryPath, JSON.stringify({ version: 1, devices: [{
      deviceId: "stopwatch-020000000001", sessionId: "watch-session-a",
      authKey: Buffer.from(KEY_A).toString("base64url"), enabled: true, canControl: true,
    }] }));
    const removed = await removePairedWatchDevices(registryPath, { deviceId: "stopwatch-020000000001" });
    assert.deepEqual(removed.map((device) => device.deviceId), ["stopwatch-020000000001"]);
    // Read back through the private-file path, which re-checks ownership and ACL.
    assert.deepEqual(await loadWatchDeviceRegistry(registryPath), { version: 1, devices: [] });
  });
});
