import assert from "node:assert/strict";
import test from "node:test";
import { createCodexApprovalRouter } from "../src/providers/codex/app-server-approval-router.ts";

test("Codex command approval routes Reject to decline without guessing risk", async () => {
  const router = createCodexApprovalRouter(
    "macbook-air",
    async (request) => {
      assert.equal(request.sessionId, "thread-1");
      assert.equal(request.turnId, "turn-1");
      assert.equal(request.kind, "command_execution");
      assert.equal(request.risk, "unknown");
      return "reject";
    },
    () => new Date("2026-08-10T00:00:00.000Z"),
  );
  assert.deepEqual(await router({
    id: 7,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", command: "npm test" },
  }), { decision: "decline" });
});

test("unsupported Codex server requests fail closed", async () => {
  const router = createCodexApprovalRouter("macbook-air", async () => "approve_once");
  await assert.rejects(() => router({ id: "x", method: "unknown/request", params: {} }));
});

test("Codex approval exposes only request-scoped available decisions", async () => {
  const router = createCodexApprovalRouter("macbook-air", async (request) => {
    assert.deepEqual(request.availableDecisions, ["approve_once", "reject"]);
    return "approve_for_session";
  });
  await assert.rejects(() => router({
    id: 8,
    method: "item/fileChange/requestApproval",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      availableDecisions: ["accept", "decline"],
    },
  }), /not available/);
});

test("Codex approval never invents approval-all when decisions are absent", async () => {
  const router = createCodexApprovalRouter("macbook-air", async (request) => {
    assert.deepEqual(request.availableDecisions, ["approve_once", "reject", "cancel"]);
    return "approve_for_session";
  });
  await assert.rejects(() => router({
    id: 10,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", command: "npm test" },
  }), /not available/);
});

test("Codex managed network prompt does not present an unrelated shell command", async () => {
  const router = createCodexApprovalRouter("macbook-air", async (request) => {
    assert.equal(request.kind, "network_access");
    assert.equal(request.title, "Codex network approval");
    assert.equal(request.detail, "https://api.example.com:443");
    return "reject";
  });
  assert.deepEqual(await router({
    id: 9,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      command: "opaque wrapper",
      networkApprovalContext: { host: "api.example.com", protocol: "https", port: 443 },
      availableDecisions: ["decline"],
    },
  }), { decision: "decline" });
});
