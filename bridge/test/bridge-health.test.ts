import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  loadBridgeHealthFile,
  writeBridgeHealthFile,
} from "../src/runtime/bridge-health.ts";

const now = new Date("2026-09-15T08:00:10.000Z");

test("bridge health writer emits only the bounded non-sensitive schema", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-health-"));
  const path = join(directory, "bridge-health.json");
  await writeBridgeHealthFile(path, {
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "succeeded", observedAt: "2026-09-15T08:00:05.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T08:00:04.000Z" },
    providers: { dsh: "ready" },
  }, { now: () => now });

  const text = await readFile(path, "utf8");
  assert.ok(Buffer.byteLength(text, "utf8") <= 2_048);
  assert.deepEqual(JSON.parse(text), {
    version: 1,
    updatedAt: "2026-09-15T08:00:10.000Z",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "succeeded", observedAt: "2026-09-15T08:00:05.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T08:00:04.000Z" },
    providers: { dsh: "ready" },
  });
  const loaded = await loadBridgeHealthFile(path, { now: () => now });
  assert.equal(loaded.fresh, true);
  assert.equal(loaded.record.providers?.dsh, "ready");
});

test("bridge health rejects stale, future, oversized, and identity-bearing records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-health-invalid-"));
  const path = join(directory, "bridge-health.json");
  const base = {
    version: 1,
    updatedAt: "2026-09-15T08:00:00.000Z",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "succeeded", observedAt: "2026-09-15T07:59:59.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T07:59:59.000Z" },
  };

  await writeFile(path, JSON.stringify({ ...base, sessionId: "must-not-be-accepted" }));
  await assert.rejects(loadBridgeHealthFile(path, { now: () => now }), /unexpected fields/u);
  await writeFile(path, JSON.stringify({ ...base, updatedAt: "2026-09-15T08:00:20.000Z" }));
  await assert.rejects(loadBridgeHealthFile(path, { now: () => now }), /future/u);
  await writeFile(path, JSON.stringify({
    ...base,
    updatedAt: "2026-09-15T07:58:00.000Z",
    authentication: { result: "succeeded", observedAt: "2026-09-15T07:57:59.000Z" },
    snapshot: { lastPublishedAt: "2026-09-15T07:57:59.000Z" },
  }));
  const stale = await loadBridgeHealthFile(path, { now: () => now });
  assert.equal(stale.fresh, false);
  await writeFile(path, JSON.stringify({ ...base, padding: "x".repeat(2_048) }));
  await assert.rejects(loadBridgeHealthFile(path, { now: () => now }), /size/u);
});

test("bridge health rejects invalid timestamps and preserves independent layers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-health-shape-"));
  const path = join(directory, "bridge-health.json");
  await writeFile(path, JSON.stringify({
    version: 1,
    updatedAt: "not-a-date",
    bridge: { process: "running", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "none", observedAt: null },
    snapshot: { lastPublishedAt: null },
  }));
  await assert.rejects(loadBridgeHealthFile(path, { now: () => now }), /timestamp/u);
  await writeFile(path, JSON.stringify({
    version: 1,
    updatedAt: "2026-09-15T08:00:09.000Z",
    bridge: { process: "stopped", listener: "listening" },
    ble: { gatt: "ready" },
    authentication: { result: "none", observedAt: null },
    snapshot: { lastPublishedAt: null },
  }));
  const layered = await loadBridgeHealthFile(path, { now: () => now });
  assert.equal(layered.record.bridge.process, "stopped");
  assert.equal(layered.record.bridge.listener, "listening");
});
