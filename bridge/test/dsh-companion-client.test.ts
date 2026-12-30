import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import {
  DSH_COMPANION_PROTOCOL_VERSION,
  DshCompanionClient,
  type DshCompanionCommand,
} from "../src/providers/dsh/companion-client.ts";
import { DshCompanionAuthError } from "../src/providers/dsh/companion-auth.ts";
import {
  TEST_COMPANION_TOKEN as TOKEN,
  withCompanionServer,
  type FakeCompanionRequest,
} from "./fixtures/dsh-companion-server.ts";

const SESSION_ID = "5e551011-0000-4000-8000-000000000001";

function readJson(request: FakeCompanionRequest): Record<string, unknown> {
  return JSON.parse(request.body.toString("utf8"));
}

function command(overrides: Partial<DshCompanionCommand> = {}): DshCompanionCommand {
  return {
    protocolVersion: DSH_COMPANION_PROTOCOL_VERSION,
    commandId: "cmd-1",
    expiresAt: new Date(Date.now() + 10_000).toISOString(),
    operation: "draft",
    sessionId: SESSION_ID,
    text: "测试 DSH。",
    ...overrides,
  };
}

function receiptFor(payload: Record<string, unknown>, activeSessionId: unknown = payload.sessionId): unknown {
  return {
    protocolVersion: DSH_COMPANION_PROTOCOL_VERSION,
    commandId: payload.commandId,
    requested: { operation: payload.operation, sessionId: payload.sessionId },
    actual: { activeSessionId },
    status: "ok",
    replayed: false,
  };
}

test("DSH Companion client sends UTF-8 to loopback and accepts exact target confirmation", async () => {
  await withCompanionServer({ handle: (request) => {
    assert.equal(request.url, "/v1/command");
    const payload = readJson(request);
    assert.equal(payload.text, "测试 DSH。");
    return { body: receiptFor(payload) };
  } }, async (port, log) => {
    const receipt = await new DshCompanionClient({ port, token: TOKEN }).execute(command());
    assert.equal(receipt.actual.activeSessionId, SESSION_ID);
    assert.deepEqual(log.requests.map((request) => `${request.method} ${request.url}`),
      ["POST /v1/auth/challenge", "POST /v1/command"]);
  });
});

test("DSH Companion client never puts the token on the wire", async () => {
  await withCompanionServer({ handle: (request) => ({ body: receiptFor(readJson(request)) }) }, async (port, log) => {
    await new DshCompanionClient({ port, token: TOKEN }).execute(command());
    for (const request of log.requests) {
      const wire = `${request.url}\n${JSON.stringify(request.headers)}\n${request.body.toString("utf8")}`;
      assert.equal(wire.includes(TOKEN), false);
      assert.doesNotMatch(String(request.headers.authorization ?? ""), /^Bearer /u);
    }
    assert.match(String(log.requests[1]!.headers.authorization), /^VibeCoding-HMAC-SHA256 challenge=[\w-]{22}, proof=[\w-]{43}$/u);
  });
});

test("DSH Companion client uses a fresh single-use challenge for every request", async () => {
  await withCompanionServer({ handle: () => ({ body: {
    protocolVersion: DSH_COMPANION_PROTOCOL_VERSION, applicationId: "deepseek-harness-desktop",
    status: "ready", rendererConnected: true, startedAt: "2026-09-28T14:00:00.000Z",
  } }) }, async (port, log) => {
    const client = new DshCompanionClient({ port, token: TOKEN });
    await client.health();
    await client.health();
    const authorizations = log.handled.map((request) => request.headers.authorization);
    assert.equal(authorizations.length, 2);
    assert.notEqual(authorizations[0], authorizations[1]);
    const nonces = log.requests.filter((request) => request.url === "/v1/auth/challenge")
      .map((request) => readJson(request).clientNonce);
    assert.equal(new Set(nonces).size, 2);
  });
});

test("DSH Companion client sends nothing to a server that cannot prove the token", async () => {
  for (const serverToken of [randomBytes(32).toString("base64url"), undefined]) {
    await withCompanionServer({ ...(serverToken ? { token: serverToken } : { fault: "wrong-server-proof" as const }),
      handle: () => ({ body: {} }) }, async (port, log) => {
      const client = new DshCompanionClient({ port, token: TOKEN });
      await assert.rejects(client.execute(command()), (error: unknown) => {
        assert.ok(error instanceof DshCompanionAuthError);
        assert.equal(error.failure, "server_unverified");
        assert.match(error.message, /did not prove the DSH Companion token/u);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      });
      await assert.rejects(client.sessions(), /did not prove/u);
      await assert.rejects(client.health(), /did not prove/u);
      // Only challenges were exchanged: no draft text, command or session query left the Bridge.
      assert.ok(log.requests.every((request) => request.url === "/v1/auth/challenge"));
      assert.equal(log.requests.some((request) => request.body.includes("测试")), false);
      assert.equal(log.handled.length, 0);
    });
  }
});

test("DSH Companion client discards responses the companion did not sign", async () => {
  for (const fault of ["wrong-response-proof", "missing-response-proof"] as const) {
    await withCompanionServer({ fault, handle: (request) => ({ body: receiptFor(readJson(request)) }) }, async (port) => {
      await assert.rejects(new DshCompanionClient({ port, token: TOKEN }).execute(command()), (error: unknown) => {
        assert.ok(error instanceof DshCompanionAuthError);
        assert.equal(error.failure, "response_unverified");
        return true;
      });
    });
  }
});

test("DSH Companion client names the required upgrade when it meets companion 0.1.7 or older", async () => {
  await withCompanionServer({ fault: "legacy-0.1.7", handle: () => ({ body: {} }) }, async (port, log) => {
    const client = new DshCompanionClient({ port, token: TOKEN });
    for (const attempt of [client.health(), client.sessions(), client.execute(command())]) {
      await assert.rejects(attempt, (error: unknown) => {
        assert.ok(error instanceof DshCompanionAuthError);
        assert.equal(error.failure, "outdated_companion");
        assert.match(error.message, /too old.*upgrade it to 0\.1\.8 or newer/u);
        return true;
      });
    }
    // The old plugin wanted a bearer token; this Bridge must not fall back to sending one.
    assert.ok(log.requests.every((request) => request.headers.authorization === undefined));
  });
});

test("DSH Companion client reports renderer health", async () => {
  await withCompanionServer({ handle: (request) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/v1/health");
    return { body: {
      protocolVersion: DSH_COMPANION_PROTOCOL_VERSION,
      applicationId: "deepseek-harness-desktop",
      status: "ready",
      rendererConnected: true,
      startedAt: "2026-09-28T14:00:00.000Z",
    } };
  } }, async (port) => {
    assert.deepEqual(await new DshCompanionClient({ port, token: TOKEN }).health(), {
      protocolVersion: DSH_COMPANION_PROTOCOL_VERSION,
      applicationId: "deepseek-harness-desktop",
      status: "ready",
      rendererConnected: true,
      startedAt: "2026-09-28T14:00:00.000Z",
    });
  });
});

test("DSH Companion client accepts a signed degraded health report", async () => {
  await withCompanionServer({ handle: () => ({ status: 503, body: {
    protocolVersion: DSH_COMPANION_PROTOCOL_VERSION, applicationId: "deepseek-harness-desktop",
    status: "degraded", rendererConnected: false, startedAt: "2026-09-28T14:00:00.000Z",
  } }) }, async (port) => {
    assert.equal((await new DshCompanionClient({ port, token: TOKEN }).health()).status, "degraded");
  });
});

test("DSH Companion client keeps valid runtime reports and drops malformed ones without failing health", async () => {
  const base = {
    protocolVersion: DSH_COMPANION_PROTOCOL_VERSION,
    applicationId: "deepseek-harness-desktop",
    status: "ready",
    rendererConnected: true,
    startedAt: "2026-09-28T14:00:00.000Z",
  };
  const bodies = [
    { ...base, runtimeVersion: "0.2.3-rc.1", baselineRuntime: "0.2.2-rc.5",
      capabilities: { composer: "ok", approvals: "unobserved" } },
    { ...base, runtimeVersion: "latest", baselineRuntime: 7, capabilities: { composer: "maybe", approvals: "ok" } },
  ];
  await withCompanionServer({ handle: () => ({ body: bodies.shift()! }) }, async (port) => {
    const client = new DshCompanionClient({ port, token: TOKEN });
    assert.deepEqual(await client.health(), { ...base, runtimeVersion: "0.2.3-rc.1", baselineRuntime: "0.2.2-rc.5",
      capabilities: { composer: "ok", approvals: "unobserved" } });
    assert.deepEqual(await client.health(), base);
  });
});

test("DSH Companion client reports whether the plugin relays approvals, and ignores a malformed value", async () => {
  const base = { protocolVersion: DSH_COMPANION_PROTOCOL_VERSION, applicationId: "deepseek-harness-desktop", status: "ready",
    rendererConnected: true, startedAt: "2026-09-28T14:00:00.000Z" };
  const bodies: unknown[] = [{ ...base, approvalsEnabled: false }, { ...base, approvalsEnabled: true }, { ...base, approvalsEnabled: "yes" }, base];
  await withCompanionServer({ handle: () => ({ body: bodies.shift()! }) }, async (port) => {
    const client = new DshCompanionClient({ port, token: TOKEN });
    assert.equal((await client.health()).approvalsEnabled, false);
    assert.equal((await client.health()).approvalsEnabled, true);
    assert.equal("approvalsEnabled" in await client.health(), false);
    assert.equal("approvalsEnabled" in await client.health(), false);
  });
});

test("DSH Companion client fails closed on a changed session or command", async () => {
  await withCompanionServer({ handle: (request) =>
    ({ body: receiptFor(readJson(request), "00000000-0000-4000-8000-000000000002") }) }, async (port) => {
    await assert.rejects(new DshCompanionClient({ port, token: TOKEN }).execute(command()), /target confirmation mismatch/u);
  });
});

test("DSH Companion client validates credentials, session IDs, text placement, and bounds", async () => {
  assert.throws(() => new DshCompanionClient({ port: 43120, token: "short" }), /256 random bits/u);
  // Well-formed but obviously not random: the 0.1.7 checks accepted these.
  for (const weak of ["x".repeat(43), "ab".repeat(22), "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"]) {
    assert.throws(() => new DshCompanionClient({ port: 43120, token: weak }), /not random enough/u);
  }
  const client = new DshCompanionClient({ port: 43120, token: TOKEN });
  await assert.rejects(client.execute(command({ sessionId: "not-a-session" })), /session ID/u);
  await assert.rejects(client.execute(command({ expiresAt: new Date(Date.now() - 1).toISOString() })), /deadline/u);
  await assert.rejects(client.execute(command({ operation: "focus", text: "unexpected" })), /only valid for draft/u);
  await assert.rejects(client.execute(command({ text: "x".repeat(64 * 1024 + 1) })), /draft text/u);
});

test("Official companion client rejects legacy identity and stale, duplicate or oversized session rows", async () => {
  const good = { protocolVersion: "2", applicationId: "deepseek-harness-desktop", ready: true,
    sampledAt: new Date().toISOString(), sessions: [{ sessionId: SESSION_ID, title: "官方对话",
      cwd: "C:/work", updatedAt: new Date().toISOString(), execution: "idle" }] };
  for (const body of [ { ...good, protocolVersion: "1" }, { ...good, applicationId: "third-party" },
    { ...good, sampledAt: new Date(Date.now() - 60_000).toISOString() },
    { ...good, sessions: [good.sessions[0], good.sessions[0]] },
    { ...good, sessions: [{ ...good.sessions[0], title: "x".repeat(513) }] },
    { ...good, ready: false } ]) {
    await withCompanionServer({ handle: () => ({ body }) }, async port => {
      await assert.rejects(new DshCompanionClient({ port, token: TOKEN }).sessions(), /Invalid official Harness/u);
    });
  }
  await withCompanionServer({ handle: request => {
    assert.equal(request.url, "/v1/sessions");
    return { body: good };
  } }, async port => {
    const result = await new DshCompanionClient({ port, token: TOKEN }).sessions();
    assert.equal(result.sessions[0]?.title, "官方对话");
  });
});

test("Oversized companion responses reject without hanging or uncaught stream errors", async () => {
  await withCompanionServer({ handle: () => ({ body: "x".repeat(2048) }) }, async port => {
    const client = new DshCompanionClient({ port, token: TOKEN, maxResponseBytes: 1024 });
    await assert.rejects(client.health(), /response exceeds|response aborted/u);
    await assert.rejects(client.sessions(), /response exceeds|response aborted/u);
    await assert.rejects(client.execute(command()), /response exceeds|response aborted/u);
  });
});

test("A companion that accepts the connection but never answers is bounded by the request deadline", async () => {
  await withCompanionServer({ handle: () => new Promise(() => { /* never */ }) }, async port => {
    const client = new DshCompanionClient({ port, token: TOKEN, timeoutMs: 200 });
    const started = Date.now();
    await assert.rejects(client.health(), /timed out/u);
    assert.ok(Date.now() - started < 2_000);
  });
});
