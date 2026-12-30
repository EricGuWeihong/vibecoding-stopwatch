import assert from "node:assert/strict";
import test from "node:test";

import { discoverClaudeCliSessions, parseClaudeAgentsJson } from "../src/providers/claude/session-discovery.ts";
import { discoverCodexThreads } from "../src/providers/codex/session-discovery.ts";

test("Codex official thread status projects running, approval, idle, and error without guessing", async () => {
  const result = await discoverCodexThreads(
    {
      async request() {
        return {
          data: [
            { id: "running", preview: "Implement transport", name: null, updatedAt: 1_786_400_000, status: { type: "active", activeFlags: [] } },
            { id: "approval", preview: "Run installer", name: "Approval task", updatedAt: 1_786_400_001, status: { type: "active", activeFlags: ["waitingOnApproval"] } },
            { id: "idle", preview: "Completed task", name: null, updatedAt: 1_786_400_002, status: { type: "idle" } },
            { id: "error", preview: "Broken task", name: null, updatedAt: 1_786_400_003, status: { type: "systemError" } },
          ],
          nextCursor: "next",
        } as never;
      },
    },
    "mac",
  );

  assert.equal(result.available, true);
  assert.deepEqual(result.tasks.map((task) => task.status), ["running", "attention", "done", "attention"]);
  assert.deepEqual(result.sessions.map((session) => session.attention), ["none", "needs_approval", "none", "blocked"]);
  assert.equal(result.nextCursor, "next");
});

test("Codex discovery skips malformed and future status values", async () => {
  const result = await discoverCodexThreads(
    { async request() { return { data: [{ id: "future", preview: "x", name: null, updatedAt: 1_786_400_000, status: { type: "paused" } }], nextCursor: null } as never; } },
    "mac",
  );
  assert.equal(result.skippedCount, 1);
  assert.deepEqual(result.sessions, []);
});

test("Codex notLoaded thread uses explicit rollout lifecycle without overriding official live states", async () => {
  const paths: string[] = [];
  const result = await discoverCodexThreads(
    {
      async request() {
        return {
          data: [
            { id: "desktop-running", path: "C:\\Users\\dev\\.codex\\sessions\\running.jsonl", preview: "Current desktop turn", name: null, updatedAt: 1_786_400_000, status: { type: "notLoaded" } },
            { id: "desktop-done", path: "/Users/dev/.codex/sessions/done.jsonl", preview: "Past desktop turn", name: null, updatedAt: 1_786_400_001, status: { type: "notLoaded" } },
            { id: "official-idle", path: "/must/not/read.jsonl", preview: "Official idle", name: null, updatedAt: 1_786_400_002, status: { type: "idle" } },
          ],
          nextCursor: null,
        } as never;
      },
    },
    "host",
    {
      nowMs: 1_786_400_500_000,
      readRolloutLifecycle: async (path) => {
        paths.push(path);
        return path.includes("running") ? "running" : "terminal";
      },
    },
  );

  assert.deepEqual(paths, [
    "C:\\Users\\dev\\.codex\\sessions\\running.jsonl",
    "/Users/dev/.codex/sessions/done.jsonl",
  ]);
  assert.deepEqual(result.tasks.map((task) => task.status), ["running", "done", "done"]);
  assert.deepEqual(result.sessions.map((session) => session.connectivity), ["online", "stale", "online"]);
});

// Both records are copied verbatim from `claude agents --json --all` on CLI
// 2.1.233, only renamed. The previous fixture invented a shape - a numeric pid
// on a background session and a status of "busy"/"waiting" - that the CLI has
// never emitted, so the parser and the test agreed with each other while
// rejecting every real record. Keep these literals matching real output.
test("Claude agents JSON projects the real background and interactive shapes", () => {
  const result = parseClaudeAgentsJson(JSON.stringify([
    { id: "5e55101c", cwd: "/Users/dev", kind: "background", startedAt: 1_786_899_162_684,
      sessionId: "5e55101c-0000-4000-8000-00000000000c", state: "done" },
    { pid: 42494, cwd: "C:\\work", kind: "interactive", startedAt: 1_787_155_585_909,
      sessionId: "5e551014-0000-4000-8000-000000000004", name: "m5-stopwatch-d1" },
  ]), "host-1");

  assert.equal(result.available, true);
  assert.equal(result.skippedCount, 0, "a real agent record must never be discarded");
  assert.deepEqual(result.sessions.map((session) => session.ownership), ["importable", "observed"]);
  assert.deepEqual(result.sessions.map((session) => session.execution), ["idle", "running"]);
  assert.deepEqual(result.tasks.map((task) => task.status), ["done", "running"]);
  assert.deepEqual(result.tasks.map((task) => task.title), ["Claude background task", "m5-stopwatch-d1"]);
});

test("Claude agents JSON keeps a session whose state is unrecognised", () => {
  // A future state value must not make a live session vanish from the Watch.
  const result = parseClaudeAgentsJson(JSON.stringify([
    { id: "x1", cwd: "/w", kind: "background", startedAt: 1_786_899_162_684, sessionId: "s-1", state: "queued" },
  ]), "host-1");
  assert.equal(result.skippedCount, 0);
  assert.deepEqual(result.tasks.map((task) => task.status), ["running"]);
});

test("Claude discovery accepts the official empty array and fails closed on bad output", async () => {
  // desktopSessions is injected so the assertion is about the CLI payload and
  // not about whichever conversations Claude Desktop happens to hold on the
  // machine running the suite.
  const empty = await discoverClaudeCliSessions("mac", {
    runner: async () => ({ exitCode: 0, stdout: "[]" }),
    desktopSessions: [],
  });
  assert.equal(empty.available, true);
  assert.deepEqual(empty.sessions, []);

  const malformed = await discoverClaudeCliSessions("mac", {
    runner: async () => ({ exitCode: 0, stdout: "not-json" }),
    desktopSessions: [],
    preferDesktopSessions: false,
  });
  assert.equal(malformed.available, false);
  assert.equal(malformed.reason, "invalid_output");

  const unavailable = await discoverClaudeCliSessions("windows", {
    runner: async () => ({ exitCode: 1, stdout: "" }),
    desktopSessions: [],
    preferDesktopSessions: false,
  });
  assert.equal(unavailable.reason, "command_unavailable");
});

test("Windows Desktop discovery never falls back to the Claude CLI", async () => {
  let invoked = false;
  const result = await discoverClaudeCliSessions("windows", {
    preferDesktopSessions: true,
    desktopSessions: [],
    runner: async () => { invoked = true; return { exitCode: 1, stdout: "" }; },
  });
  assert.equal(invoked, false);
  assert.equal(result.available, true);
  assert.deepEqual(result.sessions, []);
});
