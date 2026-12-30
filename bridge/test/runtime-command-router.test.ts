import assert from "node:assert/strict";
import test from "node:test";

import type { SessionState } from "../src/domain/session.ts";
import { BRIDGE_PROTOCOL_VERSION, type WatchCommand } from "../src/protocol/watch-command.ts";
import { RuntimeCommandRouter } from "../src/runtime/command-router.ts";
import { coordinateDesktopFocusAdapters } from "../src/desktop/session-focus.ts";

const session: SessionState = {
  hostId: "macbook-air",
  provider: "codex",
  sessionId: "thread-1",
  ownership: "managed",
  connectivity: "online",
  execution: "waiting",
  outcome: "none",
  attention: "needs_approval",
  delivery: "accepted",
  updatedAt: "2026-08-11T12:00:00.000Z",
};

const approval: Extract<WatchCommand, { action: "approval.respond" }> = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  commandId: "command-1",
  createdAt: "2026-08-11T12:00:00.000Z",
  target: { hostId: "macbook-air", provider: "codex", sessionId: "thread-1", leaseEpoch: 17 },
  action: "approval.respond",
  requestId: "approval-1",
  decision: "approve_once",
};

test("runtime routes a valid controller command to the exact provider session", async () => {
  const seen: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [session],
    getPendingApproval: () => ({
      requestId: "approval-1",
      provider: "codex",
      supportsApprovalAll: true,
      hostId: "macbook-air",
      sessionId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      kind: "command_execution",
      title: "Run tests",
      detail: "npm test",
      risk: "standard",
      availableDecisions: ["approve_once", "approve_for_session", "reject"],
      createdAt: "2026-08-11T12:00:00.000Z",
    }),
    providerAdapters: [{
      provider: "codex",
      supportsApprovalAll: true,
      async respondApproval(command) { seen.push(command.requestId); },
      async interruptTurn(command) { seen.push(command.turnId); },
    }],
  });
  assert.deepEqual(await router.handle(approval, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
                   { status: "accepted" });
  assert.deepEqual(seen, ["approval-1"]);
});

test("runtime rejects stale controllers and observed sessions before invoking providers", async () => {
  let invoked = false;
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, ownership: "observed" }],
    getPendingApproval: () => null,
    providerAdapters: [{
      provider: "codex",
      async respondApproval() { invoked = true; },
      async interruptTurn() { invoked = true; },
    }],
  });
  assert.deepEqual(await router.handle(approval, { watchSessionId: "watch-old", transportLeaseEpoch: 4 }),
                   { status: "rejected", reason: "stale_lease" });
  assert.deepEqual(await router.handle(approval, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
                   { status: "rejected", reason: "invalid_command" });
  assert.equal(invoked, false);
});

test("runtime records an approval outcome only after the Provider accepts it", async () => {
  const recorded: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air", controllerWatchSessionId: "watch-1", controllerLeaseEpoch: 17,
    getSessions: () => [session],
    getPendingApproval: () => ({
      requestId: "approval-1", provider: "codex", hostId: "macbook-air", sessionId: "thread-1",
      turnId: "turn-1", itemId: "item-1", kind: "command_execution", title: "Run tests",
      detail: "npm test", risk: "standard", availableDecisions: ["approve_once"],
      createdAt: "2026-08-11T12:00:00.000Z",
    }),
    providerAdapters: [{ provider: "codex", supportsApprovalAll: false,
      async respondApproval() {}, async interruptTurn() {} }],
    onApprovalResolved: (request, decision) => recorded.push(`${request.requestId}:${decision}`),
  });
  assert.deepEqual(await router.handle(approval, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
    { status: "accepted" });
  assert.deepEqual(recorded, ["approval-1:approve_once"]);
});

test("an exact broker-owned approval remains actionable during discovery lag", async () => {
  const seen: string[] = [];
  const pending = {
    requestId: "claude:approval-1", provider: "claude" as const, hostId: "macbook-air",
    sessionId: "claude-session-1", turnId: "claude:approval-1", itemId: "Bash",
    kind: "command_execution" as const, title: "Claude Bash approval", detail: "npm test",
    risk: "unknown" as const, availableDecisions: ["approve_once", "cancel"] as const,
    createdAt: "2026-08-11T12:00:00.000Z",
  };
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air", controllerWatchSessionId: "watch-1", controllerLeaseEpoch: 17,
    getSessions: () => [], getPendingApproval: () => pending,
    providerAdapters: [{ provider: "claude", supportsApprovalAll: true,
      async respondApproval(command) { seen.push(command.requestId); },
      async interruptTurn(command) { seen.push(command.turnId); } }],
  });
  const approve = {
    ...approval,
    target: { hostId: "macbook-air", provider: "claude" as const, sessionId: "claude-session-1", leaseEpoch: 17 },
    requestId: pending.requestId,
  };
  assert.deepEqual(await router.handle(approve, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
    { status: "accepted" });
  assert.deepEqual(seen, [pending.requestId]);
});

const focus: Extract<WatchCommand, { action: "desktop.session.focus" }> = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  commandId: "command-focus",
  createdAt: "2026-08-11T12:00:00.000Z",
  target: { hostId: "macbook-air", provider: "codex", sessionId: "thread-1", leaseEpoch: 17 },
  action: "desktop.session.focus",
  source: "task",
  sourceId: "task-1",
};

// Focus is navigation, not a write, and discovery never reports a managed
// session - so gating it on write ownership refused every Watch tap.
test("runtime focuses an observed session without requiring write ownership", async () => {
  const focused: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, ownership: "observed" }],
    focusAdapters: [{
      provider: "codex",
      async focus(target) {
        focused.push(target.sessionId);
        return { status: "focused" };
      },
    }],
  });

  assert.deepEqual(await router.handle(focus, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
                   { status: "accepted" });
  assert.deepEqual(focused, ["thread-1"]);
});

test("runtime permits authenticated desktop focus from a stale displayed lease", async () => {
  const focused: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 18,
    getSessions: () => [{ ...session, ownership: "observed" }],
    focusAdapters: [{
      provider: "codex",
      async focus(target) { focused.push(target.sessionId); return { status: "focused" }; },
    }],
  });

  assert.deepEqual(await router.handle(focus, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
                   { status: "accepted" });
  assert.deepEqual(focused, ["thread-1"]);
});

test("runtime still rejects mutations from a stale displayed lease", async () => {
  let invoked = false;
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 18,
    getSessions: () => [session],
    providerAdapters: [{
      provider: "codex", supportsApprovalAll: false,
      async respondApproval() { invoked = true; },
      async interruptTurn() { invoked = true; },
    }],
  });

  assert.deepEqual(await router.handle(approval, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
                   { status: "rejected", reason: "stale_lease" });
  assert.equal(invoked, false);
});

test("runtime still refuses to focus an offline session", async () => {
  let invoked = false;
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, ownership: "observed", connectivity: "offline" }],
    focusAdapters: [{
      provider: "codex",
      async focus() { invoked = true; return { status: "focused" }; },
    }],
  });

  assert.deepEqual(await router.handle(focus, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
                   { status: "rejected", reason: "provider_unavailable" });
  assert.equal(invoked, false);
});

// The Watch has a distinct outcome for "the application came forward but the
// conversation did not switch", and the protocol carries it - but the router
// folded app_focused into a plain rejection, so the Watch was told the switch
// was unsupported even as Claude was raised in front of the wearer.
test("runtime reports an application-only focus as its own outcome", async () => {
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, provider: "claude", ownership: "observed" }],
    focusAdapters: [{
      provider: "claude",
      async focus() { return { status: "app_focused", app: "com.anthropic.claudefordesktop" }; },
    }],
  });

  const result = await router.handle({ ...focus,
    target: { ...focus.target, provider: "claude" } }, {
    watchSessionId: "watch-1", transportLeaseEpoch: 4,
  });

  assert.deepEqual(result, { status: "accepted", outcome: "app_focused" });
});

// Dictation used to be addressed by provider name alone, which mapped claude to
// Claude Desktop unconditionally. Selecting a session running in a terminal
// therefore raised the terminal and pasted into Claude Desktop - the text landed
// in an application the wearer was not looking at.
test("runtime remembers which application a focus actually raised", async () => {
  const raised: Array<{ provider: string; app: string }> = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, provider: "claude", ownership: "observed" }],
    focusAdapters: [{
      provider: "claude",
      async focus() { return { status: "app_focused", app: "com.mitchellh.ghostty" }; },
    }],
    onApplicationFocused: (provider, app) => { raised.push({ provider, app }); },
  });

  await router.handle({ ...focus, target: { ...focus.target, provider: "claude" } },
                      { watchSessionId: "watch-1", transportLeaseEpoch: 4 });

  assert.deepEqual(raised, [{ provider: "claude", app: "com.mitchellh.ghostty" }]);
});

test("runtime invalidates a remembered application before every new focus attempt", async () => {
  const events: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, provider: "claude", ownership: "observed" }],
    focusAdapters: [{
      provider: "claude",
      async focus() { events.push("focus"); return { status: "unsupported" }; },
    }],
    onApplicationFocusInvalidated: (provider) => events.push(`invalidate:${provider}`),
    onApplicationFocused: (provider) => events.push(`focused:${provider}`),
  });

  const result = await router.handle({ ...focus, target: { ...focus.target, provider: "claude" } },
    { watchSessionId: "watch-1", transportLeaseEpoch: 4 });

  assert.deepEqual(result, { status: "rejected", reason: "provider_unavailable" });
  assert.deepEqual(events, ["invalidate:claude", "focus"]);
});

test("a duplicate same-task focus cannot erase Voice focus state before paste", async () => {
  const events: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, ownership: "observed" }],
    focusAdapters: [{
      provider: "codex",
      async focus() { events.push("focus"); return { status: "app_focused", app: "ChatGPT.exe" }; },
    }],
    isConversationFocused: (provider, sessionId) => provider === "codex" && sessionId === "thread-1",
    onApplicationFocusInvalidated: (provider) => events.push(`invalidate:${provider}`),
    onConversationFocused: (provider, sessionId) => events.push(`focused:${provider}:${sessionId}`),
  });

  assert.deepEqual(await router.handle(focus, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
    { status: "accepted", outcome: "app_focused" });
  assert.deepEqual(events, ["focus", "focused:codex:thread-1"]);
});

test("a failed duplicate same-task focus clears the cached Voice destination", async () => {
  const events: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, ownership: "observed" }],
    focusAdapters: [{
      provider: "codex",
      async focus() { events.push("focus"); return { status: "failed", reason: "closed" }; },
    }],
    isConversationFocused: () => true,
    onApplicationFocusInvalidated: (provider) => events.push(`invalidate:${provider}`),
  });

  assert.deepEqual(await router.handle(focus, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
    { status: "rejected", reason: "provider_unavailable" });
  assert.deepEqual(events, ["focus", "invalidate:codex"]);
});

test("a superseded in-flight focus cannot restore an obsolete conversation cache", async () => {
  let releaseA!: () => void;
  let releaseB!: () => void;
  let markAStarted!: () => void;
  let markBStarted!: () => void;
  const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  const aStarted = new Promise<void>((resolve) => { markAStarted = resolve; });
  const bStarted = new Promise<void>((resolve) => { markBStarted = resolve; });
  let cached: string | undefined;
  const sessions = [
    { ...session, sessionId: "thread-a", ownership: "observed" as const },
    { ...session, sessionId: "thread-b", ownership: "observed" as const },
  ];
  const adapters = coordinateDesktopFocusAdapters([{
    provider: "codex",
    async focus(target) {
      if (target.sessionId === "thread-a") {
        markAStarted();
        await gateA;
      } else {
        markBStarted();
        await gateB;
      }
      return { status: "app_focused", app: "ChatGPT.exe" };
    },
  }]);
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => sessions,
    focusAdapters: adapters,
    isConversationFocused: (_provider, sessionId) => cached === sessionId,
    onConversationFocused: (_provider, sessionId) => { cached = sessionId; },
    onApplicationFocusInvalidated: () => { cached = undefined; },
  });
  const commandA = { ...focus, target: { ...focus.target, sessionId: "thread-a" } };
  const commandB = { ...focus, commandId: "command-focus-b",
    target: { ...focus.target, sessionId: "thread-b" } };

  const resultA = router.handle(commandA, { watchSessionId: "watch-1", transportLeaseEpoch: 4 });
  await aStarted;
  const resultB = router.handle(commandB, { watchSessionId: "watch-1", transportLeaseEpoch: 4 });
  releaseA();
  assert.deepEqual(await resultA, { status: "rejected", reason: "provider_unavailable" });
  await bStarted;
  assert.equal(cached, undefined);
  releaseB();
  assert.deepEqual(await resultB, { status: "accepted", outcome: "app_focused" });
  assert.equal(cached, "thread-b");
});

test("runtime preserves the exact desktop input command target", async () => {
  const seen: WatchCommand[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [],
    desktopInput: {
      async clear(command) { seen.push(command); },
      async submit(command) { seen.push(command); },
    },
  });
  const clear: Extract<WatchCommand, { action: "desktop.input.clear" }> = {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    commandId: "command-clear",
    createdAt: "2026-09-15T12:00:00.000Z",
    target: { hostId: "macbook-air", provider: "claude", sessionId: "claude-session", leaseEpoch: 17 },
    action: "desktop.input.clear",
  };
  const submit: Extract<WatchCommand, { action: "desktop.input.submit" }> = {
    ...clear, commandId: "command-submit", action: "desktop.input.submit",
  };

  assert.deepEqual(await router.handle(clear, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
    { status: "accepted" });
  assert.deepEqual(await router.handle(submit, { watchSessionId: "watch-1", transportLeaseEpoch: 4 }),
    { status: "accepted" });
  assert.deepEqual(seen, [clear, submit]);
});

test("a COMPLETED notice marked read also brings its conversation forward on the desktop", async () => {
  const dshSession: SessionState = { ...session, provider: "dsh", sessionId: "session-1", execution: "idle",
    attention: "none" };
  const focused: string[] = [];
  let release!: () => void;
  const navigated = new Promise<void>((resolve) => { release = resolve; });
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [dshSession],
    noticeReader: { async markRead() { return { status: "accepted" }; } },
    focusAdapters: [{ provider: "dsh", async focus(target) { focused.push(target.sessionId); release(); return { status: "focused" }; } }],
  });
  const read: Extract<WatchCommand, { action: "notice.read" }> = {
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "read-1", createdAt: "2026-08-11T12:00:00.000Z",
    target: { hostId: "macbook-air", provider: "dsh", sessionId: "session-1", leaseEpoch: 17 },
    action: "notice.read", kind: "completed",
  };
  assert.deepEqual(await router.handle(read, { watchSessionId: "watch-1", transportLeaseEpoch: 1 }), { status: "accepted" });
  await navigated;
  assert.deepEqual(focused, ["session-1"]);
});

test("a refused read mark does not move the desktop", async () => {
  const focused: string[] = [];
  const router = new RuntimeCommandRouter({
    localHostId: "macbook-air",
    controllerWatchSessionId: "watch-1",
    controllerLeaseEpoch: 17,
    getSessions: () => [{ ...session, provider: "dsh", sessionId: "session-1" }],
    noticeReader: { async markRead() { return { status: "rejected", reason: "stale" }; } },
    focusAdapters: [{ provider: "dsh", async focus(target) { focused.push(target.sessionId); return { status: "focused" }; } }],
  });
  const result = await router.handle({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "read-2", createdAt: "2026-08-11T12:00:00.000Z",
    target: { hostId: "macbook-air", provider: "dsh", sessionId: "session-1", leaseEpoch: 17 },
    action: "notice.read", kind: "completed",
  }, { watchSessionId: "watch-1", transportLeaseEpoch: 1 });
  assert.equal(result.status, "rejected");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(focused, []);
});
