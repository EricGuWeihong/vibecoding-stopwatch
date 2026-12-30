import assert from "node:assert/strict";
import test from "node:test";

import { discoverClaudeCliSessions } from "../src/providers/claude/session-discovery.ts";
import { ClaudeDeepLinkFocusAdapter } from "../src/desktop/claude-deep-link-focus.ts";

const CLI_UUID = "5e551016-0000-4000-8000-000000000006";

const desktop = [
  // Attached to a live CLI session: the agent row already covers it.
  { desktopSessionId: "local_7d3a022b", cliSessionId: CLI_UUID, title: "StopWatch work",
    cwd: "/tmp", lastActivityAt: "2026-08-29T14:00:00.000Z", archived: false },
  // Desktop-only: `claude agents --json` never reports this one.
  { desktopSessionId: "local_0365ce4a", cliSessionId: null, title: "Hello World",
    cwd: "/tmp", lastActivityAt: "2026-04-06T17:41:00.020Z", archived: false },
];

const agentsJson = JSON.stringify([
  { kind: "interactive", sessionId: CLI_UUID, name: "cli-nickname", pid: 22142,
    startedAt: "2026-08-29T13:00:00.000Z", cwd: "/tmp" },
]);

test("a Desktop-only conversation is listed even though no CLI agent reports it", async () => {
  const discovery = await discoverClaudeCliSessions("mac", {
    preferDesktopSessions: false,
    runner: async () => ({ exitCode: 0, stdout: agentsJson }),
    desktopSessions: desktop,
    desktopTitles: new Map([[CLI_UUID, "StopWatch work"]]),
    transcriptTitles: new Map(),
  });

  const ids = discovery.tasks.map((task) => task.sessionId);
  assert.deepEqual(ids, [CLI_UUID, "local_0365ce4a"]);
  // The attached conversation is not duplicated as a second row.
  assert.equal(ids.filter((id) => id === "local_7d3a022b").length, 0);

  const desktopOnly = discovery.sessions.find((s) => s.sessionId === "local_0365ce4a");
  // Nothing can be approved or interrupted through a conversation with no CLI
  // process, so it is observed rather than importable.
  assert.equal(desktopOnly?.ownership, "observed");
});

test("macOS Claude preserves the existing conversation deep-link focus result", async () => {
  const opened: string[] = [];
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "darwin",
    opener: async (url) => { opened.push(url); },
    fallback: { provider: "claude", focus: async () => { throw new Error("must not fall back"); } },
  });

  const cli = await adapter.focus({ sessionId: CLI_UUID } as never);
  const desktopOnly = await adapter.focus({ sessionId: "local_0365ce4a" } as never);

  assert.deepEqual(cli, { status: "focused" });
  assert.deepEqual(desktopOnly, { status: "focused" });
  assert.deepEqual(opened, [
    `claude://resume?session=${CLI_UUID}`,
    "claude://code/continue?session=local_0365ce4a",
  ]);
});

test("Windows prefers Claude Desktop conversations and does not invoke CLI discovery", async () => {
  let invoked = false;
  const discovery = await discoverClaudeCliSessions("windows", {
    preferDesktopSessions: true,
    runner: async () => { invoked = true; return { exitCode: 0, stdout: agentsJson }; },
    desktopSessions: desktop,
  });

  assert.equal(invoked, false);
  assert.deepEqual(discovery.tasks.map((task) => task.sessionId),
    ["local_7d3a022b", "local_0365ce4a"]);
});

test("Windows switches a local Claude Desktop task through UI Automation", async () => {
  const focused: string[] = [];
  const target = "win32-window:123:456:Claude.exe";
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32",
    opener: async () => { throw new Error("must not open a slow deep link"); },
    windowsDesktopFocus: async (sessionId) => { focused.push(sessionId); return target; },
  });

  assert.deepEqual(await adapter.focus({ sessionId: "local_0365ce4a" } as never), {
    status: "app_focused",
    app: target,
  });
  assert.deepEqual(focused, ["local_0365ce4a"]);
});

test("a post-open focus records the actual Windows Claude application", async () => {
  const opened: string[] = [];
  const target = "win32-window:123:456:Claude.exe";
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32",
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    opener: async (url) => { opened.push(url); },
    afterOpen: async () => target,
    fallback: { provider: "claude", focus: async () => { throw new Error("must not fall back"); } },
  });

  assert.deepEqual(await adapter.focus({ sessionId: CLI_UUID } as never), {
    status: "app_focused",
    app: target,
  });
  assert.deepEqual(opened, [`claude://resume?session=${CLI_UUID}`]);
});

test("a Windows Claude deep link fails closed when its foreground target cannot be verified", async () => {
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32",
    opener: async () => undefined,
    afterOpen: async () => null,
    fallback: { provider: "claude", focus: async () => ({
      status: "unsupported", reason: "No exact Windows target.",
    }) },
  });
  const result = await adapter.focus({ sessionId: CLI_UUID } as never);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /verify.*target/i);
});

test("a session id matching neither published shape falls back to the application", async () => {
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "darwin",
    opener: async () => { throw new Error("must not be opened"); },
    fallback: { provider: "claude", focus: async () => ({ status: "app_focused", app: "com.anthropic.claudefordesktop" }) },
  });

  // Refused rather than interpolated: a crafted id must not reach another route.
  const result = await adapter.focus({ sessionId: "../settings" } as never);
  assert.deepEqual(result, { status: "app_focused", app: "com.anthropic.claudefordesktop" });
});

test("Windows Claude reports verified application focus without claiming the exact conversation", async () => {
  const oldWindow = "win32-window:123:456:Claude.exe";
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32", opener: async () => undefined,
    beforeOpen: async () => oldWindow,
    afterOpen: async () => oldWindow,
    fallback: { provider: "claude", focus: async () => { throw new Error("unexpected fallback"); } },
  });
  const result = await adapter.focus({ sessionId: "local_B" } as never);
  assert.deepEqual(result, { status: "app_focused", app: oldWindow });
});

test("Windows accepts a successfully dispatched Claude Desktop conversation link", async () => {
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32", opener: async () => undefined,
    fallback: { provider: "claude", focus: async () => { throw new Error("unexpected fallback"); } },
  });
  assert.equal((await adapter.focus({ sessionId: CLI_UUID } as never)).status, "focused");
});

test("a late Claude observation cannot overwrite the newer selected window", async () => {
  let started!: () => void;
  const observing = new Promise<void>((resolve) => { started = resolve; });
  let release!: (target: string) => void;
  const oldObservation = new Promise<string>((resolve) => { release = resolve; });
  let observations = 0;
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32", opener: async () => undefined,
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    afterOpen: async () => {
      if (++observations === 1) { started(); return await oldObservation; }
      return "win32-window:300:400:Claude.exe";
    },
    fallback: { provider: "claude", focus: async () => { throw new Error("unexpected fallback"); } },
  });
  const old = adapter.focus({ sessionId: "local_A" } as never);
  await observing;
  const latest = await adapter.focus({ sessionId: "local_B" } as never);
  release("win32-window:100:200:Claude.exe");

  assert.deepEqual(latest, { status: "app_focused", app: "win32-window:300:400:Claude.exe" });
  assert.equal((await old).status, "unsupported");
});

test("a superseded Claude opener failure cannot invoke its application fallback", async () => {
  let started!: () => void;
  const opening = new Promise<void>((resolve) => { started = resolve; });
  let reject!: (error: Error) => void;
  const oldOpen = new Promise<void>((_resolve, fail) => { reject = fail; });
  let fallbacks = 0;
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32",
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    opener: async (url) => { if (url.endsWith("local_A")) { started(); await oldOpen; } },
    afterOpen: async () => "win32-window:300:400:Claude.exe",
    fallback: { provider: "claude", focus: async () => {
      fallbacks += 1;
      return { status: "app_focused", app: "win32-window:100:200:Claude.exe" };
    } },
  });
  const old = adapter.focus({ sessionId: "local_A" } as never);
  await opening;
  await adapter.focus({ sessionId: "local_B" } as never);
  reject(new Error("late opener failure"));

  assert.equal((await old).status, "unsupported");
  assert.equal(fallbacks, 0);
});

test("a late Claude fallback result is retired after a newer selection", async () => {
  let started!: () => void;
  const fallingBack = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const oldFallback = new Promise<void>((resolve) => { release = resolve; });
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32", opener: async () => undefined,
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    afterOpen: async () => "win32-window:300:400:Claude.exe",
    fallback: { provider: "claude", focus: async () => {
      started();
      await oldFallback;
      return { status: "app_focused", app: "win32-window:100:200:Claude.exe" };
    } },
  });
  const old = adapter.focus({ sessionId: "invalid/id" } as never);
  await fallingBack;
  await adapter.focus({ sessionId: "local_B" } as never);
  release();
  assert.equal((await old).status, "unsupported");
});

test("a Windows Claude fallback cannot upgrade its result to an exact conversation", async () => {
  const adapter = new ClaudeDeepLinkFocusAdapter({
    platform: "win32", opener: async () => { throw new Error("must not open"); },
    fallback: { provider: "claude", focus: async () => ({ status: "focused" }) },
  });
  assert.equal((await adapter.focus({ sessionId: "invalid/id" } as never)).status, "unsupported");
});
