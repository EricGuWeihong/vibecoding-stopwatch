import assert from "node:assert/strict";
import { mkdtemp, readFile, rename } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  atomicPrivateWrite,
  loadWatchDeviceRegistry,
  parseWatchDeviceRegistry,
  upsertPairedWatchDevice,
  WatchDeviceRegistryView,
} from "../src/runtime/device-registry.ts";

const key = Buffer.alloc(32, 0x33).toString("base64url");

test("Watch registry resolves only enabled devices and grants one controller", () => {
  const registry = parseWatchDeviceRegistry({
    version: 1,
    devices: [
      { deviceId: "watch-main", sessionId: "watch-session-1", authKey: key, enabled: true, canControl: true },
      { deviceId: "watch-readonly", sessionId: "watch-session-2", authKey: key, enabled: true, canControl: false },
      { deviceId: "watch-disabled", sessionId: "watch-session-3", authKey: key, enabled: false, canControl: false },
    ],
  });
  const view = new WatchDeviceRegistryView(registry);
  assert.equal(view.resolveAuthKey("watch-session-1")?.byteLength, 32);
  assert.equal(view.resolveAuthKey("watch-session-3"), null);
  assert.equal(view.canControl("watch-session-1"), true);
  assert.equal(view.canControl("watch-session-2"), false);
});

test("Watch registry rejects duplicate identities, weak keys, and multiple controllers", () => {
  assert.throws(() => parseWatchDeviceRegistry({
    version: 1,
    devices: [{ deviceId: "watch", sessionId: "session", authKey: Buffer.alloc(32).toString("base64url"), enabled: true, canControl: true }],
  }), /auth key/);
  assert.throws(() => parseWatchDeviceRegistry({
    version: 1,
    devices: [
      { deviceId: "watch", sessionId: "session-1", authKey: key, enabled: true, canControl: false },
      { deviceId: "watch", sessionId: "session-2", authKey: key, enabled: true, canControl: false },
    ],
  }), /Duplicate/);
  assert.throws(() => parseWatchDeviceRegistry({
    version: 1,
    devices: [
      { deviceId: "watch-1", sessionId: "session-1", authKey: key, enabled: true, canControl: true },
      { deviceId: "watch-2", sessionId: "session-2", authKey: key, enabled: true, canControl: true },
    ],
  }), /Only one/);
});

test("pairing atomically replaces one hardware identity and transfers controller lease", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-registry-"));
  const path = join(directory, "devices.json");
  await upsertPairedWatchDevice(path, {
    deviceId: "watch-one", sessionId: "session-old", authKey: Buffer.alloc(32, 0x11), enabled: true, canControl: true,
  });
  await upsertPairedWatchDevice(path, {
    deviceId: "watch-two", sessionId: "session-two", authKey: Buffer.alloc(32, 0x22), enabled: true, canControl: true,
  });
  await upsertPairedWatchDevice(path, {
    deviceId: "watch-one", sessionId: "session-new", authKey: Buffer.alloc(32, 0x33), enabled: true, canControl: true,
  });
  const registry = await loadWatchDeviceRegistry(path);
  assert.equal(registry.devices.length, 2);
  assert.equal(registry.devices.find((device) => device.deviceId === "watch-one")?.sessionId, "session-new");
  assert.equal(registry.devices.find((device) => device.deviceId === "watch-two")?.canControl, false);
  assert.equal((await readFile(path, "utf8")).endsWith("\n"), true);
});

async function temporaryFiles(directory: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return (await readdir(directory)).filter((name) => name.endsWith(".tmp"));
}

test("atomic private write restricts and validates an empty temporary before writing a secret", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-atomic-order-"));
  const path = join(directory, "devices.json");
  const order: string[] = [];
  await atomicPrivateWrite(path, "secret", {
    harden: async (temporary) => {
      order.push("harden");
      assert.equal((await readFile(temporary)).byteLength, 0);
    },
    validate: async (temporary) => {
      order.push("validate");
      assert.equal((await readFile(temporary)).byteLength, 0);
    },
    writeSecret: async (handle, contents) => {
      order.push("write");
      await handle.writeFile(contents);
    },
    replace: async (temporary, destination) => {
      order.push("rename");
      await rename(temporary, destination);
    },
  });
  assert.deepEqual(order, ["harden", "validate", "write", "rename"]);
  assert.equal(await readFile(path, "utf8"), "secret");
});

test("atomic private write preserves old bytes and removes temporary files after every pre-rename failure", async () => {
  const failurePoints = ["harden", "validate", "writeSecret", "replace"] as const;
  for (const failurePoint of failurePoints) {
    const directory = await mkdtemp(join(tmpdir(), `vibecoding-atomic-${failurePoint}-`));
    const path = join(directory, "devices.json");
    await atomicPrivateWrite(path, "old");
    const failure = async () => { throw new Error(`${failurePoint} failed`); };
    const overrides = failurePoint === "writeSecret"
      ? { writeSecret: async (handle: FileHandle) => {
          await handle.writeFile("partial-secret");
          throw new Error("writeSecret failed");
        } }
      : { [failurePoint]: failure };
    await assert.rejects(atomicPrivateWrite(path, "new-secret", overrides),
      new RegExp(`${failurePoint} failed`, "u"));
    assert.equal(await readFile(path, "utf8"), "old");
    assert.deepEqual(await temporaryFiles(directory), []);
  }
});

test("concurrent registry upserts serialize instead of silently losing devices", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-registry-concurrent-"));
  const path = join(directory, "devices.json");
  await upsertPairedWatchDevice(path, {
    deviceId: "watch-base", sessionId: "session-base", authKey: Buffer.alloc(32, 0x10), enabled: true, canControl: false,
  });
  await Promise.all([1, 2, 3, 4].map((index) => upsertPairedWatchDevice(path, {
    deviceId: `watch-${index}`,
    sessionId: `session-${index}`,
    authKey: Buffer.alloc(32, 0x10 + index),
    enabled: true,
    canControl: false,
  })));
  const registry = await loadWatchDeviceRegistry(path);
  assert.deepEqual(registry.devices.map((device) => device.deviceId).sort(),
    ["watch-1", "watch-2", "watch-3", "watch-4", "watch-base"]);
});
