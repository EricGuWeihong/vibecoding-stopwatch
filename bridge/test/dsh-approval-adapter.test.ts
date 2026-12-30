import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker } from "../src/domain/approval-broker.ts";
import { DshApprovalAdapter, DshApprovalClient, DshApprovalsDisabledError, type DshApprovalObservation, type DshApprovalTransport } from "../src/providers/dsh/approval-adapter.ts";
import { RuntimeCommandRouter } from "../src/runtime/command-router.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import type { WatchCommand } from "../src/protocol/watch-command.ts";
import { TEST_COMPANION_TOKEN, withCompanionServer } from "./fixtures/dsh-companion-server.ts";
const session = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
function observation(): DshApprovalObservation {
  return { observationId: "ticket-1", requestId: "approval:1", sessionId: session, rendererId: "renderer-1", generation: 1,
    expiresAt: new Date(Date.now() + 30_000).toISOString(), context: JSON.stringify({
      applicationId: "deepseek-harness-desktop", providerId: "dsh", sessionId: session, title: "Test task", cwd: "C:/work",
      requestId: "approval:1", toolName: "shell", callId: "call-1", reason: "Execute command", displayReason: null,
      turn: 1, step: 0, callSeq: 2, arguments: '{"command":"echo 审批  测试\\nnext"}',
    }) };
}
class FakeTransport implements DshApprovalTransport {
  current: DshApprovalObservation | null = observation();
  seen: { observation: DshApprovalObservation; commandId: string; decision: string }[] = [];
  fail = false;
  async observe() { return structuredClone(this.current); }
  async respond(observation: DshApprovalObservation, commandId: string, decision: "allow" | "deny") {
    this.seen.push({ observation, commandId, decision });
    if (this.fail) throw new Error("lost receipt");
    this.current = null;
  }
}
async function fixture() {
  const client = new FakeTransport(), broker = new ApprovalBroker(), adapter = new DshApprovalAdapter("work-pc", client, broker);
  await adapter.observeSession(session);
  return { client, broker, adapter };
}
function command(broker: ApprovalBroker): Extract<WatchCommand, { action: "approval.respond" }> {
  return { protocolVersion: "0.2.0", commandId: "manual-1", createdAt: new Date().toISOString(),
    target: { hostId: "work-pc", provider: "dsh", sessionId: session, leaseEpoch: 17 },
    action: "approval.respond", requestId: broker.current!.requestId, decision: "approve_once" };
}
for (const decision of ["approve_once", "reject"] as const) test(`DSH explicit ${decision} binds the complete exact context`, async () => {
  const { client, broker, adapter } = await fixture();
  assert.equal(client.seen.length, 0);
  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [], approval: broker.current });
  // Intent title and the command itself; the wire folds the line break.
  assert.equal(broker.current!.title, "执行命令 · Test task");
  assert.equal(broker.current!.detail, "echo 审批 测试 next");
  assert.equal(snapshot.approval!.title, "执行命令 · Test task");
  assert.equal(snapshot.approval!.detail, "echo 审批 测试 next");
  const original = structuredClone(client.current);
  await adapter.respondApproval({ ...command(broker), decision });
  assert.deepEqual(client.seen, [{ observation: original, commandId: "manual-1", decision: decision === "approve_once" ? "allow" : "deny" }]);
  assert.equal(broker.current, null); adapter.close();
});
for (const change of ["provider", "host", "session", "all", "request"] as const) test(`DSH refuses wrong ${change} without writing`, async () => {
  const { client, broker, adapter } = await fixture(); const cmd = command(broker);
  if (change === "provider") cmd.target = { ...cmd.target, provider: "codex" };
  if (change === "host") cmd.target = { ...cmd.target, hostId: "other" };
  if (change === "session") cmd.target = { ...cmd.target, sessionId: "other" };
  if (change === "all") cmd.decision = "approve_for_session";
  if (change === "request") cmd.requestId = "other";
  await assert.rejects(adapter.respondApproval(cmd)); assert.equal(client.seen.length, 0); adapter.close();
});
for (const change of ["arguments", "generation", "withdrawn"] as const) test(`DSH rechecks ${change} immediately before manual approval`, async () => {
  const { client, broker, adapter } = await fixture(); const cmd = command(broker);
  if (change === "arguments") { const context = JSON.parse(client.current!.context); context.arguments = "changed"; client.current!.context = JSON.stringify(context); }
  if (change === "generation") client.current!.generation++;
  if (change === "withdrawn") client.current = null;
  await assert.rejects(adapter.respondApproval(cmd), /changed/); assert.equal(client.seen.length, 0); adapter.close();
});
test("DSH never replays an uncertain decision after another snapshot", async () => {
  const { client, broker, adapter } = await fixture(); const cmd = command(broker); client.fail = true;
  await assert.rejects(adapter.respondApproval(cmd), /lost/); await adapter.observeSession(session);
  assert.equal(broker.current, null); await assert.rejects(adapter.respondApproval(cmd));
  assert.equal(client.seen.length, 1); adapter.close();
});
test("DSH operation too long to show in full is not offered on the Watch", async () => {
  const client = new FakeTransport(), broker = new ApprovalBroker();
  const context = JSON.parse(client.current!.context);
  context.arguments = JSON.stringify({ command: `echo ${"汉".repeat(400)}` }); client.current!.context = JSON.stringify(context);
  const adapter = new DshApprovalAdapter("work-pc", client, broker); await adapter.observeSession(session);
  // Approving an operation the wearer cannot read in full is not allowed;
  // the session still shows as waiting and is answered on the desktop.
  assert.equal(broker.current, null);
  adapter.close();
});
test("DSH operation that fits is shown in full and approval binds the whole context", async () => {
  const client = new FakeTransport(), broker = new ApprovalBroker();
  const context = JSON.parse(client.current!.context);
  context.arguments = JSON.stringify({ command: `echo ${"汉".repeat(160)}` }); client.current!.context = JSON.stringify(context);
  const adapter = new DshApprovalAdapter("work-pc", client, broker); await adapter.observeSession(session);
  const detail = broker.current!.detail;
  assert.equal(detail, `echo ${"汉".repeat(160)}`);
  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [], approval: broker.current });
  assert.equal(snapshot.approval!.detail, detail);
  const original = structuredClone(client.current);
  await adapter.respondApproval(command(broker));
  assert.deepEqual(client.seen, [{ observation: original, commandId: "manual-1", decision: "allow" }]);
  adapter.close();
});
test("DSH common router checks controller and lease, then resolves only the matching manual approval", async () => {
  const { client, broker, adapter } = await fixture(); const cmd = command(broker); let accepted = 0;
  const router = new RuntimeCommandRouter({ localHostId: "work-pc", controllerWatchSessionId: "watch-1", controllerLeaseEpoch: 17,
    getSessions: () => [], getPendingApproval: () => broker.current, providerAdapters: [adapter], onApprovalResolved: () => accepted++ });
  assert.equal((await router.handle(cmd, { watchSessionId: "wrong", transportLeaseEpoch: 1 })).status, "rejected");
  assert.equal((await router.handle({ ...cmd, target: { ...cmd.target, leaseEpoch: 16 } }, { watchSessionId: "watch-1", transportLeaseEpoch: 1 })).status, "rejected");
  assert.equal(client.seen.length, 0);
  assert.deepEqual(await router.handle(cmd, { watchSessionId: "watch-1", transportLeaseEpoch: 1 }), { status: "accepted" });
  assert.equal(accepted, 1); adapter.close();
});
for (const mismatch of ["none", "task", "receipt", "utf8", "oversize", "old-plugin"] as const) test(`DSH authenticated bounded HTTP contract: ${mismatch}`, async () => {
  const ticket = observation();
  await withCompanionServer({ ...(mismatch === "old-plugin" ? { fault: "legacy-0.1.7" as const } : {}), handle: (request) => {
    if (mismatch === "utf8") return { body: Buffer.from([0xff]) };
    if (mismatch === "oversize") return { body: "x".repeat(20_000) };
    if (request.method === "POST") {
      const body = JSON.parse(request.body.toString("utf8"));
      assert.equal(body.decision, "allow"); assert.equal(body.context, ticket.context);
      return { body: { protocolVersion: "2", status: "ok", sessionId: session,
        commandId: mismatch === "receipt" ? "wrong" : body.commandId } };
    }
    return { body: { protocolVersion: "2", status: "ok", sessionId: mismatch === "task" ? "wrong" : session, approvals: [ticket] } };
  } }, async (port, log) => {
    const client = new DshApprovalClient({ port, token: TEST_COMPANION_TOKEN });
    if (mismatch === "old-plugin") await assert.rejects(client.observe(session), /too old.*0\.1\.8/u);
    else if (["task", "utf8", "oversize"].includes(mismatch)) await assert.rejects(client.observe(session));
    else {
      const observed = await client.observe(session); assert.deepEqual(observed, ticket);
      if (mismatch === "receipt") await assert.rejects(client.respond(observed!, "manual-1", "allow"), /identity/);
      else await client.respond(observed!, "manual-1", "allow");
    }
    assert.ok(log.handled.length <= 2, "no hidden retries");
    assert.ok(log.requests.length <= 4, "one challenge per request, nothing more");
    for (const request of log.requests) {
      assert.equal(`${JSON.stringify(request.headers)}${request.body.toString("utf8")}`.includes(TEST_COMPANION_TOKEN), false);
    }
  });
});
for (const fault of ["wrong-server-proof", "wrong-response-proof", "missing-response-proof"] as const) test(`DSH approval decision is never delivered to or accepted from an unproven companion: ${fault}`, async () => {
  const ticket = observation();
  await withCompanionServer({ fault, handle: (request) => request.method === "POST"
    ? { body: { protocolVersion: "2", status: "ok", sessionId: session, commandId: JSON.parse(request.body.toString("utf8")).commandId } }
    : { body: { protocolVersion: "2", status: "ok", sessionId: session, approvals: [ticket] } } }, async (port, log) => {
    const client = new DshApprovalClient({ port, token: TEST_COMPANION_TOKEN });
    await assert.rejects(client.observe(session), /did not prove|did not authenticate/u);
    await assert.rejects(client.respond(ticket, "manual-1", "allow"), /did not prove|did not authenticate/u);
    if (fault === "wrong-server-proof") {
      // The impostor only ever saw challenge requests: no task id, no decision.
      assert.equal(log.handled.length, 0);
      assert.ok(log.requests.every((request) => request.url === "/v1/auth/challenge"));
    }
  });
});
test("DSH approval transport rejects placeholder tokens", () => {
  assert.throws(() => new DshApprovalClient({ port: 27971, token: "a".repeat(43) }), /Invalid DSH approval transport config/u);
  assert.throws(() => new DshApprovalClient({ port: 80, token: TEST_COMPANION_TOKEN }), /Invalid DSH approval transport config/u);
});

const DISABLED = { status: 403, body: { protocolVersion: "2", error: { code: "APPROVALS_DISABLED", message: "approvals are turned off" } } };
test("DSH approval client recognises the plugin's signed 'approvals off' answer, and only a signed one", async () => {
  await withCompanionServer({ handle: () => DISABLED }, async (port, log) => {
    const client = new DshApprovalClient({ port, token: TEST_COMPANION_TOKEN });
    await assert.rejects(client.observe(session), (error: unknown) => error instanceof DshApprovalsDisabledError && /approvals: false/u.test(error.message));
    await assert.rejects(client.respond(observation(), "manual-1", "allow"), DshApprovalsDisabledError);
    assert.equal(log.handled.length, 2, "no hidden retries");
  });
  // The same body without the companion's proof is not believed: it could come from any program on the port.
  await withCompanionServer({ fault: "missing-response-proof", handle: () => DISABLED }, async (port) => {
    await assert.rejects(new DshApprovalClient({ port, token: TEST_COMPANION_TOKEN }).observe(session),
      (error: unknown) => !(error instanceof DshApprovalsDisabledError) && /did not authenticate/u.test((error as Error).message));
  });
  // Another refusal stays an ordinary failure.
  for (const reply of [{ status: 403, body: { protocolVersion: "2", error: { code: "ORIGIN_NOT_ALLOWED" } } },
    { status: 503, body: { protocolVersion: "2", error: { code: "APPROVALS_DISABLED" } } }, { status: 403, body: "not json" }]) {
    await withCompanionServer({ handle: () => reply }, async (port) => {
      await assert.rejects(new DshApprovalClient({ port, token: TEST_COMPANION_TOKEN }).observe(session),
        (error: unknown) => !(error instanceof DshApprovalsDisabledError) && /unavailable \(\d+\)/u.test((error as Error).message));
    });
  }
});
test("DSH approvals turned off in the plugin: nothing on the Watch, one log line, slow re-check, recovery", async (t) => {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => { lines.push(String(chunk)); return true; });
  const events = () => lines.filter((line) => line.includes("vibecoding.dsh.approvals")).map((line) => JSON.parse(line));
  let now = 1_000_000, off = true, calls = 0;
  const client: DshApprovalTransport = {
    async observe() { calls += 1; if (off) throw new DshApprovalsDisabledError(); return observation(); },
    async respond() { /* not reached */ },
  };
  const broker = new ApprovalBroker(), adapter = new DshApprovalAdapter("work-pc", client, broker, { now: () => now });
  const online = [{ hostId: "work-pc", provider: "dsh", sessionId: session, connectivity: "online" }] as never;
  assert.equal(adapter.approvalsState, "unknown");
  await adapter.observeSession(session);
  assert.equal(adapter.approvalsState, "disabled");
  assert.equal(broker.current, null, "the Watch is offered no DSH approval");
  // Every session sync and timer tick during the next minute asks nothing and logs nothing.
  for (let tick = 0; tick < 50; tick += 1) { now += 1_000; adapter.syncSessions(online); }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(events().map((event) => event.state), ["disabled"]);
  assert.match(events()[0].message, /approvals: false/u);
  // After a minute it asks once more; still off, still one line.
  now += 11_000; adapter.syncSessions(online);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.deepEqual(events().map((event) => event.state), ["disabled"]);
  // Switched on (Desktop was restarted with approvals: true): the next check finds it.
  off = false; now += 61_000; adapter.syncSessions(online);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.approvalsState, "enabled");
  assert.deepEqual(events().map((event) => event.state), ["disabled", "enabled"]);
  assert.ok(broker.current, "the approval is offered now");
  adapter.close();
});
test("DSH approvals that work from the start announce nothing", async (t) => {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => { lines.push(String(chunk)); return true; });
  const { adapter } = await fixture();
  assert.equal(adapter.approvalsState, "enabled");
  assert.equal(lines.filter((line) => line.includes("vibecoding.dsh.approvals")).length, 0);
  adapter.close();
});