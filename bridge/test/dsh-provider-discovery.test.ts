import assert from "node:assert/strict";
import test from "node:test";
import { discoverDshProviderSessions } from "../src/providers/dsh/provider-discovery.ts";
import type { DshCompanionHealth, DshCompanionSessions } from "../src/providers/dsh/companion-client.ts";

const row = { sessionId: "5e551011-0000-4000-8000-000000000001", title: "官方桌面对话",
  cwd: "C:\\work", updatedAt: new Date().toISOString(), execution: "running" as const };
const health = { protocolVersion: "2" as const, applicationId: "deepseek-harness-desktop" as const,
  status: "ready" as const, rendererConnected: true, startedAt: new Date().toISOString() };
const snapshot = (): DshCompanionSessions => ({ protocolVersion: "2", applicationId: "deepseek-harness-desktop",
  ready: true, sampledAt: new Date().toISOString(), sessions: [row] });

test("Official provider publishes authenticated live Desktop sessions, not cached CLI history", async () => {
  const result = await discoverDshProviderSessions("pc", { companion: {
    health: async () => health, sessions: async () => snapshot(),
  } });
  assert.equal(result.available, true);
  assert.equal(result.sessions[0]?.sessionId, row.sessionId);
  assert.equal(result.tasks[0]?.title, row.title);
  assert.equal(result.tasks[0]?.hostId, "pc");
  assert.equal(result.tasks[0]?.provider, "dsh");
});

test("Stopped, old or disconnected Desktop never publishes historical tasks", async () => {
  for (const badHealth of [ { ...health, status: "degraded", rendererConnected: false },
    { ...health, applicationId: "third-party" }, { ...health, protocolVersion: "1" } ]) {
    let called = false;
    const result = await discoverDshProviderSessions("pc", { companion: {
      health: async () => badHealth as DshCompanionHealth,
      sessions: async () => { called = true; return snapshot(); },
    } });
    assert.equal(result.available, false);
    assert.deepEqual(result.tasks, []);
    assert.equal(called, false);
  }
});

test("Missing ready snapshot fails closed even when renderer socket is connected", async () => {
  const result = await discoverDshProviderSessions("pc", { companion: {
    health: async () => health, sessions: async () => { throw new Error("snapshot unavailable"); },
  } });
  assert.equal(result.available, false);
  assert.deepEqual(result.tasks, []);
});

test("DSH discovery timing is quiet when fast and reports slow or failed discovery", async () => {
  const fastEvents: unknown[] = [];
  let fastNow = 0;
  await discoverDshProviderSessions("pc", { companion: {
    health: async () => health, sessions: async () => snapshot(),
  }, now: () => fastNow++, slowThresholdMs: 100, onTiming: (event) => fastEvents.push(event) });
  assert.deepEqual(fastEvents, []);

  const slowEvents: unknown[] = [];
  let slowNow = 0;
  await discoverDshProviderSessions("pc", { companion: {
    health: async () => health, sessions: async () => snapshot(),
  }, now: () => { slowNow += 800; return slowNow; }, slowThresholdMs: 750,
  onTiming: (event) => slowEvents.push(event) });
  assert.deepEqual(slowEvents, [{ event: "vibecoding.dsh.timing", stage: "discovery",
    durationMs: 800, sessionId: null, outcome: "ok" }]);

  const failedEvents: unknown[] = [];
  let failedNow = 0;
  await discoverDshProviderSessions("pc", { companion: {
    health: async () => { throw new Error("private endpoint detail"); }, sessions: async () => snapshot(),
  }, now: () => failedNow++, onTiming: (event) => failedEvents.push(event) });
  assert.deepEqual(failedEvents, [{ event: "vibecoding.dsh.timing", stage: "discovery",
    durationMs: 1, sessionId: null, outcome: "failed" }]);
  assert.doesNotMatch(JSON.stringify(failedEvents), /private endpoint detail/u);
});
