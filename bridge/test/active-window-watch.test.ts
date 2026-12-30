import assert from "node:assert/strict";
import test from "node:test";

import { ActiveWindowInput, type HelperInvocation, type HelperRunner } from "../src/input/active-window-input.ts";
import { ActiveWindowWatcher } from "../src/input/active-window-watch.ts";

function watcherOver(responses: HelperInvocation[], now: () => number): {
  watcher: ActiveWindowWatcher;
  calls: () => number;
} {
  let index = 0;
  const runner: HelperRunner = async () => responses[Math.min(index++, responses.length - 1)]!;
  return {
    watcher: new ActiveWindowWatcher({
      hostId: "test-host",
      input: new ActiveWindowInput({ executable: "helper", runner }),
      ttlMs: 1_000,
      now,
    }),
    calls: () => index,
  };
}

const ok = (app: string, bundleId: string): HelperInvocation =>
  ({ stdout: JSON.stringify({ app, bundleId }), stderr: "", exitCode: 0 });

test("the first read never blocks, even before any sample exists", () => {
  const { watcher } = watcherOver([ok("Claude", "com.anthropic.claudefordesktop")], () => 0);
  // Synchronous by contract: snapshot building must not await a process spawn.
  assert.equal(watcher.current(), null);
});

test("a refreshed window is served from cache without respawning", async () => {
  let clock = 0;
  const { watcher, calls } = watcherOver([ok("终端", "com.apple.Terminal")], () => clock);
  await watcher.refresh();
  assert.deepEqual(watcher.current(), { app: "终端", bundleId: "com.apple.Terminal", hostId: "test-host" });
  clock = 500;
  assert.deepEqual(watcher.current(), { app: "终端", bundleId: "com.apple.Terminal", hostId: "test-host" });
  assert.equal(calls(), 1, "a fresh value must not trigger another spawn");
});

test("a failing helper keeps the last known window instead of blanking it", async () => {
  let clock = 0;
  const responses: HelperInvocation[] = [
    ok("Claude", "com.anthropic.claudefordesktop"),
    { stdout: "", stderr: '{"error":"accessibility_denied","hint":"..."}', exitCode: 1 },
  ];
  const { watcher } = watcherOver(responses, () => clock);
  await watcher.refresh();
  clock = 2_000;
  await watcher.refresh();
  assert.deepEqual(watcher.current(), { app: "Claude", bundleId: "com.anthropic.claudefordesktop", hostId: "test-host" },
    "a denied helper must not erase the window the Watch is displaying");
});

test("concurrent refreshes collapse into one spawn", async () => {
  const { watcher, calls } = watcherOver([ok("终端", "com.apple.Terminal")], () => 0);
  await Promise.all([watcher.refresh(), watcher.refresh(), watcher.refresh()]);
  assert.equal(calls(), 1);
});

test("a stale value is still served while its refresh is in flight", async () => {
  let clock = 0;
  const { watcher } = watcherOver([ok("终端", "com.apple.Terminal")], () => clock);
  await watcher.refresh();
  clock = 10_000;
  // Stale by the TTL, but the answer is immediate rather than absent.
  assert.deepEqual(watcher.current(), { app: "终端", bundleId: "com.apple.Terminal", hostId: "test-host" });
});

test("awaiting a refresh that is already in flight still waits for the sample", async () => {
  // A background refresh started by current() must not make a later
  // `await refresh()` return before any value has been sampled.
  let clock = 0;
  const { watcher, calls } = watcherOver([ok("Claude", "com.anthropic.claudefordesktop")], () => clock);
  watcher.current();          // fires the background refresh and returns null
  await watcher.refresh();    // must join it rather than return immediately
  assert.deepEqual(watcher.current(), { app: "Claude", bundleId: "com.anthropic.claudefordesktop", hostId: "test-host" });
  assert.equal(calls(), 1, "joining an in-flight refresh must not spawn a second helper");
});
