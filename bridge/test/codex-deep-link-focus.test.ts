import assert from "node:assert/strict";
import test from "node:test";

import {
  CodexDeepLinkFocusAdapter,
  createPlatformDeepLinkOpener,
  defaultDesktopFocusAdapters,
} from "../src/desktop/codex-deep-link-focus.ts";
import type { SessionState } from "../src/domain/session.ts";
import { ClaudeDeepLinkFocusAdapter } from "../src/desktop/claude-deep-link-focus.ts";

const session: SessionState = {
  hostId: "macbook-air",
  provider: "codex",
  sessionId: "01a0000d-0000-7000-8000-00000000000d",
  ownership: "observed",
  connectivity: "online",
  execution: "running",
  outcome: "none",
  attention: "none",
  delivery: "accepted",
  updatedAt: "2026-08-20T10:00:00+08:00",
};

test("macOS Codex preserves the existing deep-link focus result", async () => {
  const opened: string[] = [];
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "darwin",
    opener: async (url) => { opened.push(url); },
  });

  const result = await adapter.focus(session);

  assert.deepEqual(result, { status: "focused" });
  assert.deepEqual(opened, ["codex://threads/01a0000d-0000-7000-8000-00000000000d"]);
});

test("Codex focus adapter refuses a thread id that is not a bare identifier", async () => {
  const opened: string[] = [];
  const adapter = new CodexDeepLinkFocusAdapter({
    opener: async (url) => { opened.push(url); },
  });

  for (const sessionId of ["../settings/connections", "a b", "thread-1?x=1", ""]) {
    const result = await adapter.focus({ ...session, sessionId });
    assert.equal(result.status, "failed", `expected refusal for ${JSON.stringify(sessionId)}`);
  }
  assert.deepEqual(opened, []);
});

test("Codex focus adapter reports failure when the deep link cannot be opened", async () => {
  const adapter = new CodexDeepLinkFocusAdapter({
    opener: async () => { throw new Error("open exited with 1"); },
  });

  const result = await adapter.focus(session);

  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /open exited with 1/);
});

test("Default focus adapters cover both providers on macOS and Windows", () => {
  assert.deepEqual(defaultDesktopFocusAdapters("darwin").map((adapter) => adapter.provider),
                   ["codex", "claude"]);
  assert.deepEqual(defaultDesktopFocusAdapters("win32").map((adapter) => adapter.provider),
                   ["codex", "claude"]);
  assert.deepEqual(defaultDesktopFocusAdapters("linux"), []);
});

test("Codex focus can raise the Windows app after dispatching its deep link", async () => {
  const events: string[] = [];
  const target = "win32-window:123:456:Codex.exe";
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32",
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    opener: async () => { events.push("open"); },
    afterOpen: async () => { events.push("verify"); return target; },
  });
  assert.deepEqual(await adapter.focus(session), { status: "app_focused", app: target });
  assert.deepEqual(events, ["open", "verify"]);
});

test("Codex focus fails closed when Windows cannot verify the deep-linked target", async () => {
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32",
    opener: async () => undefined,
    afterOpen: async () => null,
  });
  const result = await adapter.focus(session);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /verify.*target/i);
});

test("Windows deep-link opener uses the native URL protocol handler without a shell", async () => {
  const launches: Array<{ executable: string; args: readonly string[] }> = [];
  const opener = createPlatformDeepLinkOpener("win32", async (executable, args) => {
    launches.push({ executable, args });
  });

  await opener("codex://threads/01a0000d-0000-7000-8000-00000000000d");

  assert.equal(launches.length, 1);
  // An absolute System32 path, never a bare name resolved through the search path.
  assert.match(launches[0]!.executable, /^[A-Za-z]:\\.*\\System32\\rundll32\.exe$/u);
  assert.deepEqual(launches[0]!.args,
    ["url.dll,FileProtocolHandler", "codex://threads/01a0000d-0000-7000-8000-00000000000d"]);
});

test("Windows reports application focus without claiming the exact deep-linked conversation", async () => {
  const oldWindow = "win32-window:123:456:Codex.exe";
  const opened: string[] = [];
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32",
    opener: async (url) => { opened.push(url); },
    beforeOpen: async () => oldWindow,
    afterOpen: async () => oldWindow,
  });

  const result = await adapter.focus({ ...session, sessionId: "thread-B" });

  assert.deepEqual(opened, ["codex://threads/thread-B"]);
  assert.deepEqual(result, { status: "app_focused", app: oldWindow });
});

test("Windows accepts a successfully dispatched Codex task link without blocking on foreground observation", async () => {
  const adapter = new CodexDeepLinkFocusAdapter({ platform: "win32", opener: async () => undefined });
  assert.equal((await adapter.focus(session)).status, "focused");
});

test("a late Codex observation cannot overwrite the newer selected window", async () => {
  let started!: () => void;
  const observing = new Promise<void>((resolve) => { started = resolve; });
  let release!: (target: string) => void;
  const oldObservation = new Promise<string>((resolve) => { release = resolve; });
  let observations = 0;
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32", opener: async () => undefined,
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    afterOpen: async () => {
      if (++observations === 1) { started(); return await oldObservation; }
      return "win32-window:300:400:Codex.exe";
    },
  });
  const old = adapter.focus({ ...session, sessionId: "thread-A" });
  await observing;
  const latest = await adapter.focus({ ...session, sessionId: "thread-B" });
  release("win32-window:100:200:Codex.exe");

  assert.deepEqual(latest, { status: "app_focused", app: "win32-window:300:400:Codex.exe" });
  assert.equal((await old).status, "unsupported");
});

test("a superseded Codex opener never starts a late foreground observation", async () => {
  let started!: () => void;
  const opening = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const oldOpen = new Promise<void>((resolve) => { release = resolve; });
  let observations = 0;
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32",
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    opener: async (url) => { if (url.endsWith("thread-A")) { started(); await oldOpen; } },
    afterOpen: async () => { observations += 1; return "win32-window:300:400:Codex.exe"; },
  });
  const old = adapter.focus({ ...session, sessionId: "thread-A" });
  await opening;
  await adapter.focus({ ...session, sessionId: "thread-B" });
  release();

  assert.equal((await old).status, "unsupported");
  assert.equal(observations, 1);
});

test("a shared navigation generation also retires Codex when Claude is selected", async () => {
  const navigation = { generation: 0 };
  let started!: () => void;
  const observing = new Promise<void>((resolve) => { started = resolve; });
  let release!: (target: string) => void;
  const oldObservation = new Promise<string>((resolve) => { release = resolve; });
  const codex = new CodexDeepLinkFocusAdapter({
    platform: "win32", navigation, opener: async () => undefined,
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    afterOpen: async () => { started(); return await oldObservation; },
  });
  const claude = new ClaudeDeepLinkFocusAdapter({
    platform: "win32", navigation, opener: async () => undefined,
    beforeOpen: async () => "win32-window:10:20:explorer.exe",
    afterOpen: async () => "win32-window:300:400:Claude.exe",
    fallback: { provider: "claude", focus: async () => { throw new Error("unexpected fallback"); } },
  });
  const old = codex.focus(session);
  await observing;
  const latest = await claude.focus({ ...session, provider: "claude", sessionId: "local_new" });
  release("win32-window:100:200:Codex.exe");

  assert.deepEqual(latest, { status: "app_focused", app: "win32-window:300:400:Claude.exe" });
  assert.equal((await old).status, "unsupported");
});

test("a superseded pre-navigation snapshot cannot dispatch the old deep link", async () => {
  let started!: () => void;
  const observing = new Promise<void>((resolve) => { started = resolve; });
  let release!: (target: string) => void;
  const oldSnapshot = new Promise<string>((resolve) => { release = resolve; });
  let snapshots = 0;
  const opened: string[] = [];
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32", opener: async (url) => { opened.push(url); },
    beforeOpen: async () => {
      if (++snapshots === 1) { started(); return await oldSnapshot; }
      return "win32-window:10:20:explorer.exe";
    },
    afterOpen: async () => "win32-window:300:400:Codex.exe",
  });
  const old = adapter.focus({ ...session, sessionId: "thread-A" });
  await observing;
  await adapter.focus({ ...session, sessionId: "thread-B" });
  release("win32-window:100:200:Codex.exe");

  assert.equal((await old).status, "unsupported");
  assert.deepEqual(opened, ["codex://threads/thread-B"]);
});

test("the default Windows factory waits for and retains the exact Codex window", async () => {
  const opened: string[] = [];
  const observations: Array<readonly [string | undefined, number | undefined]> = [];
  const exact = "win32-window:300:400:Codex.exe";
  const adapters = defaultDesktopFocusAdapters("win32", {
    opener: async (url) => { opened.push(url); },
    input: { frontmost: async (expected, waitMs) => {
      observations.push([expected, waitMs]);
      return { app: "Codex", bundleId: exact };
    } },
  });
  assert.deepEqual(await adapters[0]!.focus(session), { status: "app_focused", app: exact });
  assert.deepEqual(await adapters[1]!.focus({ ...session, provider: "claude", sessionId: "local_B" }),
    { status: "focused" });
  assert.deepEqual(opened, [`codex://threads/${session.sessionId}`, "claude://code/continue?session=local_B"]);
  assert.deepEqual(observations, [["provider:codex", 10_000], [exact, 2_000]]);
});

test("the default Windows factory fails closed when Codex foreground cannot be verified", async () => {
  const adapters = defaultDesktopFocusAdapters("win32", {
    opener: async () => undefined,
    input: { frontmost: async () => { throw new Error("not foreground"); } },
  });
  assert.equal((await adapters[0]!.focus({ ...session, sessionId: "thread-B" })).status, "failed");
  assert.deepEqual(await adapters[1]!.focus({ ...session, provider: "claude", sessionId: "local_B" }),
    { status: "focused" });
});

test("Windows can retain a provider-verified application when the previous identity was unavailable", async () => {
  const adapter = new CodexDeepLinkFocusAdapter({
    platform: "win32", opener: async () => undefined,
    beforeOpen: async () => null,
    afterOpen: async () => "win32-window:300:400:Codex.exe",
  });
  assert.deepEqual(await adapter.focus(session), {
    status: "app_focused", app: "win32-window:300:400:Codex.exe",
  });
});
