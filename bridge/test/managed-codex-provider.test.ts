import assert from "node:assert/strict";
import test from "node:test";

import { ApprovalBroker } from "../src/domain/approval-broker.ts";
import type { SessionState } from "../src/domain/session.ts";
import { BRIDGE_PROTOCOL_VERSION } from "../src/protocol/watch-command.ts";
import { createManagedCodexProvider, type ManagedCodexClient } from "../src/providers/codex/managed-provider.ts";

test("managed Codex provider resumes before submitting and marks only its own thread writable", async () => {
  const calls: string[] = [];
  const client: ManagedCodexClient = {
    async request<T>(method, params) {
      calls.push(method);
      if (method === "thread/resume") return { thread: { id: params?.threadId } } as T;
      if (method === "turn/start") return { turn: { id: "turn-1", status: "inProgress" } } as T;
      return {} as T;
    },
    notify(method) { calls.push(method); },
  };
  const provider = await createManagedCodexProvider("macbook-air", { client });
  assert.equal(await provider.submitText("thread-1", "Run the focused tests"), "turn-1");
  assert.deepEqual(calls, ["initialize", "initialized", "thread/resume", "turn/start"]);
  const sessions: readonly SessionState[] = [{
    hostId: "macbook-air", provider: "codex", sessionId: "thread-1", ownership: "observed",
    connectivity: "online", execution: "running", outcome: "none", attention: "none",
    delivery: "accepted", updatedAt: "2026-08-11T12:00:00.000Z",
  }, {
    hostId: "macbook-air", provider: "codex", sessionId: "thread-2", ownership: "observed",
    connectivity: "online", execution: "idle", outcome: "none", attention: "none",
    delivery: "accepted", updatedAt: "2026-08-11T12:00:00.000Z",
  }];
  assert.deepEqual(provider.projectOwnership(sessions).map((session) => session.ownership), ["managed", "observed"]);
});

test("managed Codex approval and interrupt use the exact pending request and turn", async () => {
  const calls: Array<{ method: string; params?: Readonly<Record<string, unknown>> }> = [];
  const client: ManagedCodexClient = {
    async request<T>(method, params) {
      calls.push({ method, params });
      if (method === "thread/resume") return { thread: { id: params?.threadId } } as T;
      return {} as T;
    },
    notify() {},
  };
  const broker = new ApprovalBroker();
  const provider = await createManagedCodexProvider("macbook-air", { client, broker });
  await provider.resumeSession("thread-1");
  const decision = broker.request({
    requestId: "approval-1", provider: "codex", hostId: "macbook-air", sessionId: "thread-1",
    turnId: "turn-1", itemId: "item-1", kind: "command_execution", title: "Run tests",
    detail: "npm test", risk: "standard", availableDecisions: ["reject"],
    createdAt: "2026-08-11T12:00:00.000Z",
  });
  await provider.respondApproval({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "command-1",
    createdAt: "2026-08-11T12:00:01.000Z",
    target: { hostId: "macbook-air", provider: "codex", sessionId: "thread-1", leaseEpoch: 3 },
    action: "approval.respond", requestId: "approval-1", decision: "reject",
  });
  assert.equal(await decision, "reject");
  await provider.interruptTurn({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "command-2",
    createdAt: "2026-08-11T12:00:02.000Z",
    target: { hostId: "macbook-air", provider: "codex", sessionId: "thread-1", leaseEpoch: 3 },
    action: "turn.interrupt", turnId: "turn-1",
  });
  assert.deepEqual(calls.at(-1), {
    method: "turn/interrupt", params: { threadId: "thread-1", turnId: "turn-1" },
  });
});
