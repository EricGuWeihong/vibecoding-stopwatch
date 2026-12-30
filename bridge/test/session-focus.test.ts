import assert from "node:assert/strict";
import test from "node:test";

import { coordinateDesktopFocusAdapters, routeDesktopSessionFocus,
  selectDesktopConversation } from "../src/desktop/session-focus.ts";
import { BRIDGE_PROTOCOL_VERSION, type WatchCommand } from "../src/protocol/watch-command.ts";
import type { SessionState } from "../src/domain/session.ts";

const session: SessionState = {
  hostId: "macbook-air",
  provider: "codex",
  sessionId: "thread-1",
  ownership: "managed",
  connectivity: "online",
  execution: "running",
  outcome: "none",
  attention: "none",
  delivery: "accepted",
  updatedAt: "2026-08-11T10:00:00+08:00",
};

const command: Extract<WatchCommand, { action: "desktop.session.focus" }> = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  commandId: "focus-1",
  target: { hostId: "macbook-air", provider: "codex", sessionId: "thread-1", leaseEpoch: 2 },
  createdAt: "2026-08-11T10:00:00+08:00",
  action: "desktop.session.focus",
  source: "task",
  sourceId: "task-1",
};

test("Desktop focus router invokes only the exact local session adapter", async () => {
  const seen: string[] = [];
  const result = await routeDesktopSessionFocus(command, {
    localHostId: "macbook-air",
    sessions: [session],
    adapters: [{
      provider: "codex",
      async focus(target) {
        seen.push(target.sessionId);
        return { status: "focused" };
      },
    }],
  });

  assert.deepEqual(result, { status: "focused" });
  assert.deepEqual(seen, ["thread-1"]);
});

test("explicit Voice task selection never falls back to a different recent conversation", () => {
  const newer = { ...session, sessionId: "thread-2", updatedAt: "2026-10-10T12:00:00+08:00" };
  assert.equal(selectDesktopConversation([session, newer], "codex", "macbook-air", "missing"), null);
  assert.equal(selectDesktopConversation([session, newer], "codex", "macbook-air", "thread-1")?.sessionId,
    "thread-1");
  assert.equal(selectDesktopConversation([session, newer], "codex", "macbook-air")?.sessionId,
    "thread-2");
  assert.equal(selectDesktopConversation([{ ...newer, connectivity: "offline" }],
    "codex", "macbook-air", "thread-2"), null);
});

// Focus navigates the desktop; it does not write to the session. Requiring write
// ownership held the whole feature closed, because provider discovery only ever
// reports observed and importable sessions - a Watch tap could never reach an
// adapter at all.
test("Desktop focus router routes an observed session, which discovery is all that reports", async () => {
  const seen: string[] = [];
  const result = await routeDesktopSessionFocus(command, {
    localHostId: "macbook-air",
    sessions: [{ ...session, ownership: "observed" }],
    adapters: [{
      provider: "codex",
      async focus(target) {
        seen.push(target.sessionId);
        return { status: "focused" };
      },
    }],
  });

  assert.deepEqual(result, { status: "focused" });
  assert.deepEqual(seen, ["thread-1"]);
});

// Codex reports every thread that is not currently loaded into an App Server as
// stale, which is all of them as far as a freshly spawned one can tell. That
// describes execution, not reachability: the deep link opens a thread whether or
// not it is loaded, so refusing a stale session left nothing focusable at all.
test("Desktop focus router routes a stale session, since a conversation need not be live to be opened", async () => {
  const result = await routeDesktopSessionFocus(command, {
    localHostId: "macbook-air",
    sessions: [{ ...session, ownership: "observed", connectivity: "stale" }],
    adapters: [{ provider: "codex", async focus() { return { status: "focused" }; } }],
  });

  assert.deepEqual(result, { status: "focused" });
});

test("Desktop focus router fails closed for another host, an unknown session or one that is offline", async () => {
  assert.equal((await routeDesktopSessionFocus(command, {
    localHostId: "windows-11",
    sessions: [session],
  })).status, "wrong_host");

  assert.equal((await routeDesktopSessionFocus(command, {
    localHostId: "macbook-air",
    sessions: [{ ...session, sessionId: "thread-2" }],
  })).status, "unknown_session");

  assert.equal((await routeDesktopSessionFocus(command, {
    localHostId: "macbook-air",
    sessions: [{ ...session, ownership: "observed", connectivity: "offline" }],
  })).status, "offline_session");
});

test("Desktop focus router reports unsupported when no documented adapter is configured", async () => {
  const result = await routeDesktopSessionFocus(command, {
    localHostId: "macbook-air",
    sessions: [session],
  });
  assert.equal(result.status, "unsupported");
});

test("desktop focus coordination leaves the newest provider in front", async () => {
  const events: string[] = [];
  let releaseDsh!: () => void;
  const dshGate = new Promise<void>((resolve) => { releaseDsh = resolve; });
  const adapters = coordinateDesktopFocusAdapters([
    {
      provider: "dsh",
      focus: async () => {
        events.push("dsh:start");
        await dshGate;
        events.push("dsh:end");
        return { status: "focused" };
      },
    },
    {
      provider: "codex",
      focus: async () => {
        events.push("codex");
        return { status: "focused" };
      },
    },
  ]);
  const dsh = adapters.find((adapter) => adapter.provider === "dsh")!;
  const codex = adapters.find((adapter) => adapter.provider === "codex")!;
  const first = dsh.focus({ provider: "dsh" } as never);
  await Promise.resolve();
  const second = codex.focus({ provider: "codex" } as never);
  releaseDsh();
  assert.equal((await first).status, "failed");
  assert.equal((await second).status, "focused");
  assert.deepEqual(events, ["dsh:start", "dsh:end", "codex"]);
});

test("desktop focus coordination coalesces the newest duplicate and drops an obsolete request", async () => {
  const events: string[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const adapters = coordinateDesktopFocusAdapters([
    {
      provider: "dsh",
      focus: async () => {
        events.push("dsh");
        await gate;
        return { status: "focused" };
      },
    },
    {
      provider: "codex",
      focus: async () => {
        events.push("codex");
        return { status: "focused" };
      },
    },
  ]);
  const dsh = adapters.find((adapter) => adapter.provider === "dsh")!;
  const codex = adapters.find((adapter) => adapter.provider === "codex")!;
  const running = dsh.focus({ provider: "dsh" } as never);
  await Promise.resolve();
  const obsolete = codex.focus({ provider: "codex" } as never);
  const newest = dsh.focus({ provider: "dsh" } as never);
  releaseFirst();
  await running;
  assert.equal((await obsolete).status, "failed");
  assert.equal((await newest).status, "focused");
  assert.deepEqual(events, ["dsh"]);
});

test("duplicate pending focus requests share one successful navigation", async () => {
  let releaseDsh!: () => void;
  const gate = new Promise<void>((resolve) => { releaseDsh = resolve; });
  let codexCalls = 0;
  const adapters = coordinateDesktopFocusAdapters([
    { provider: "dsh", async focus() { await gate; return { status: "focused" }; } },
    { provider: "codex", async focus() { codexCalls += 1; return { status: "focused" }; } },
  ]);
  const dsh = adapters.find((adapter) => adapter.provider === "dsh")!;
  const codex = adapters.find((adapter) => adapter.provider === "codex")!;
  const blocking = dsh.focus({ hostId: "host", provider: "dsh", sessionId: "dsh-1" } as never);
  await Promise.resolve();
  const first = codex.focus({ hostId: "host", provider: "codex", sessionId: "thread-1" } as never);
  const duplicate = codex.focus({ hostId: "host", provider: "codex", sessionId: "thread-1" } as never);
  assert.equal(first, duplicate);
  releaseDsh();
  await blocking;
  assert.equal((await first).status, "focused");
  assert.equal(codexCalls, 1);
});
