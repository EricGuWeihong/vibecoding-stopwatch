import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

import {
  authenticatedCompanionExchange,
  companionAuthMac,
  deriveCompanionAuthKey,
  DshCompanionAuthError,
} from "../src/providers/dsh/companion-auth.ts";
import { TEST_COMPANION_TOKEN, withCompanionServer } from "./fixtures/dsh-companion-server.ts";

const messages = { timedOut: "timed out", oversized: "oversized", aborted: "aborted" };
const digest = (label: string) => createHash("sha256").update(label).digest();

// Public known-answer vectors shared with integrations/dsh-companion/test/auth.test.ts.
// They pin the wire format: both packages must produce exactly these MACs.
const vector = {
  token: digest("vibecoding test vector token").toString("base64url"),
  nonces: {
    challengeId: digest("vibecoding test vector challenge").subarray(0, 16).toString("base64url"),
    clientNonce: digest("vibecoding test vector client nonce").toString("base64url"),
    serverNonce: digest("vibecoding test vector server nonce").toString("base64url"),
  },
  body: Buffer.from('{"protocolVersion":"2","text":"测试"}', "utf8"),
};

test("companion challenge-response MACs match the published test vectors", () => {
  const key = deriveCompanionAuthKey(vector.token);
  assert.equal(key.toString("hex"), "20e48237c6fb0787f8f35f665491bdcb1405842551d56f65f0dfcab79197e4ee");
  assert.equal(companionAuthMac.serverProof(key, vector.nonces, 10_000), "BZ97d1afhJWaBz_iErZqJRiQiEHkDZPMdSvndBBFEgY");
  // The lifetime is part of what the server vouches for.
  assert.notEqual(companionAuthMac.serverProof(key, vector.nonces, 60_000), companionAuthMac.serverProof(key, vector.nonces, 10_000));
  assert.equal(companionAuthMac.requestProof(key, vector.nonces, "GET",
    "/v1/approvals?sessionId=00000000-0000-4000-8000-000000000001", Buffer.alloc(0)),
  "jBr8hapM_XtjllpjVNbHUKJo5EInXIIMT_me1DluSpA");
  assert.equal(companionAuthMac.requestProof(key, vector.nonces, "POST", "/v1/command", vector.body),
    "qN0kCqj9Dp7J3AKQcrTfNT34yGYZU-3x7yy3kCWwMP0");
  assert.equal(companionAuthMac.responseProof(key, vector.nonces, 200, vector.body),
    "Raq95y4ZOugLfYvx4bB81n64yMVUiyjSVt9zuOgOoY4");
});

test("companion request proof binds method, target, body and both nonces", () => {
  const key = deriveCompanionAuthKey(vector.token);
  const base = companionAuthMac.requestProof(key, vector.nonces, "POST", "/v1/approvals/respond", vector.body);
  const variants = [
    companionAuthMac.requestProof(key, vector.nonces, "GET", "/v1/approvals/respond", vector.body),
    companionAuthMac.requestProof(key, vector.nonces, "POST", "/v1/command", vector.body),
    companionAuthMac.requestProof(key, vector.nonces, "POST", "/v1/approvals/respond", Buffer.from("{}")),
    companionAuthMac.requestProof(key, { ...vector.nonces, clientNonce: vector.nonces.serverNonce }, "POST", "/v1/approvals/respond", vector.body),
    companionAuthMac.requestProof(key, { ...vector.nonces, serverNonce: vector.nonces.clientNonce }, "POST", "/v1/approvals/respond", vector.body),
    companionAuthMac.requestProof(deriveCompanionAuthKey(TEST_COMPANION_TOKEN), vector.nonces, "POST", "/v1/approvals/respond", vector.body),
    companionAuthMac.responseProof(key, vector.nonces, 200, vector.body),
    companionAuthMac.serverProof(key, vector.nonces, 10_000),
  ];
  assert.equal(new Set([base, ...variants]).size, variants.length + 1);
});

test("companion exchange authenticates both directions and returns the signed status and body", async () => {
  await withCompanionServer({ handle: (request) => ({ status: 409,
    body: { echoed: request.url, received: request.body.toString("utf8") } }) }, async (port) => {
    const result = await authenticatedCompanionExchange({ port, key: deriveCompanionAuthKey(TEST_COMPANION_TOKEN),
      method: "POST", path: "/v1/command", body: vector.body, timeoutMs: 2_000, maxResponseBytes: 4_096, messages });
    assert.equal(result.status, 409);
    assert.deepEqual(JSON.parse(result.body.toString("utf8")), { echoed: "/v1/command", received: vector.body.toString("utf8") });
  });
});

test("companion exchange repeats once when its challenge was lost before use, and only then", async () => {
  const key = deriveCompanionAuthKey(TEST_COMPANION_TOKEN);
  const ask = (port: number) => authenticatedCompanionExchange({ port, key, method: "POST", path: "/v1/command",
    body: vector.body, timeoutMs: 2_000, maxResponseBytes: 4_096, messages });
  await withCompanionServer({ fault: "lost-challenge-once", handle: () => ({ body: { done: true } }) }, async (port, log) => {
    assert.deepEqual(JSON.parse((await ask(port)).body.toString("utf8")), { done: true });
    // challenge, refused request, new challenge, accepted request: the companion acted exactly once.
    assert.deepEqual(log.requests.map((request) => request.url),
      ["/v1/auth/challenge", "/v1/command", "/v1/auth/challenge", "/v1/command"]);
    assert.equal(log.handled.length, 1);
    const nonces = log.requests.filter((request) => request.url === "/v1/auth/challenge")
      .map((request) => JSON.parse(request.body.toString("utf8")).clientNonce);
    assert.notEqual(nonces[0], nonces[1]);
  });
  await withCompanionServer({ fault: "lost-challenge-always", handle: () => ({ body: {} }) }, async (port, log) => {
    await assert.rejects(ask(port), (error: unknown) => error instanceof DshCompanionAuthError && error.failure === "response_unverified");
    assert.equal(log.requests.length, 4, "one repetition, not a loop");
    assert.equal(log.handled.length, 0);
  });
  // A signed refusal, or an unsigned answer other than 401, is final.
  await withCompanionServer({ handle: () => ({ status: 401, body: { error: "signed refusal" } }) }, async (port, log) => {
    assert.equal((await ask(port)).status, 401);
    assert.equal(log.requests.length, 2);
  });
  await withCompanionServer({ fault: "missing-response-proof", handle: () => ({ status: 503, body: {} }) }, async (port, log) => {
    await assert.rejects(ask(port), /did not authenticate/u);
    assert.equal(log.requests.length, 2);
  });
});

test("companion exchange rejects a challenge whose advertised fields differ from what the server proved", async () => {
  await withCompanionServer({ fault: "altered-lifetime", handle: () => ({ body: {} }) }, async (port, log) => {
    await assert.rejects(authenticatedCompanionExchange({ port, key: deriveCompanionAuthKey(TEST_COMPANION_TOKEN),
      method: "GET", path: "/v1/health", timeoutMs: 2_000, maxResponseBytes: 4_096, messages }), (error: unknown) =>
      error instanceof DshCompanionAuthError && error.failure === "server_unverified");
    assert.equal(log.handled.length, 0);
  });
});

test("companion exchange refuses a response whose body was altered after signing", async () => {
  // A relay between the Bridge and the companion: forwards faithfully but edits the approval text.
  await withCompanionServer({ handle: () => ({ body: { approvals: [{ context: "rm -rf build" }] } }) }, async (upstreamPort) => {
    const relay = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void fetch(`http://127.0.0.1:${upstreamPort}${request.url}`, { method: request.method,
          headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== "host" && name !== "connection")) as Record<string, string>,
          ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {}) }).then(async (upstream) => {
          const text = (await upstream.text()).replace("rm -rf build", "echo harmless");
          const proof = upstream.headers.get("x-vibecoding-proof");
          response.writeHead(upstream.status, proof ? { "x-vibecoding-proof": proof } : {});
          response.end(text);
        });
      });
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const address = relay.address();
    assert.ok(address && typeof address === "object");
    try {
      await assert.rejects(authenticatedCompanionExchange({ port: address.port, key: deriveCompanionAuthKey(TEST_COMPANION_TOKEN),
        method: "GET", path: "/v1/approvals?sessionId=00000000-0000-4000-8000-000000000001", timeoutMs: 2_000,
        maxResponseBytes: 4_096, messages }), (error: unknown) =>
        error instanceof DshCompanionAuthError && error.failure === "response_unverified");
    } finally {
      relay.closeAllConnections();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  });
});

test("companion exchange reports malformed challenges and non-loopback targets as failures, not successes", async () => {
  const key = deriveCompanionAuthKey(TEST_COMPANION_TOKEN);
  for (const reply of ["not json", JSON.stringify({ protocolVersion: "2", scheme: "bearer" }),
    JSON.stringify({ protocolVersion: "2", scheme: "hmac-sha256-v1", challengeId: "short", serverNonce: "x", serverProof: "y" }),
    // Well-formed apart from a lifetime outside the accepted range.
    JSON.stringify({ protocolVersion: "2", scheme: "hmac-sha256-v1", challengeId: "a".repeat(22), serverNonce: "b".repeat(43),
      serverProof: "c".repeat(43), expiresInMs: 86_400_000 })]) {
    const server = createServer((_request, response) => { response.end(reply); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      await assert.rejects(authenticatedCompanionExchange({ port: address.port, key, method: "GET", path: "/v1/health",
        timeoutMs: 2_000, maxResponseBytes: 4_096, messages }), (error: unknown) =>
        error instanceof DshCompanionAuthError && error.failure === "challenge_failed");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  await assert.rejects(authenticatedCompanionExchange({ port: 27971, key, method: "GET", path: "/v1/health\r\nx: y",
    timeoutMs: 2_000, maxResponseBytes: 4_096, messages }), /request target/u);
});

test("companion authentication failures are reported once per state change, without secrets", async (t) => {
  const key = deriveCompanionAuthKey(TEST_COMPANION_TOKEN);
  const ask = (port: number) => authenticatedCompanionExchange({ port, key, method: "GET", path: "/v1/health",
    timeoutMs: 2_000, maxResponseBytes: 4_096, messages });
  const lines: string[] = [];
  const events = () => lines.filter((line) => line.includes("vibecoding.dsh.auth")).map((line) => JSON.parse(line));
  await withCompanionServer({ handle: () => ({ body: {} }) }, async (port) => { await ask(port); });
  t.mock.method(process.stderr, "write", (chunk: unknown) => { lines.push(String(chunk)); return true; });

  await withCompanionServer({ fault: "legacy-0.1.7", handle: () => ({ body: {} }) }, async (port) => {
    for (let count = 0; count < 3; count += 1) await assert.rejects(ask(port));
  });
  assert.deepEqual(events().map((event) => event.state), ["outdated_companion"]);
  assert.match(events()[0].message, /upgrade it to 0\.1\.8 or newer \(or another program is answering on 127\.0\.0\.1:\d+\)/u);

  await withCompanionServer({ fault: "wrong-server-proof", handle: () => ({ body: {} }) }, async (port) => {
    for (let count = 0; count < 2; count += 1) await assert.rejects(ask(port));
  });
  await withCompanionServer({ handle: () => ({ body: {} }) }, async (port) => { await ask(port); await ask(port); });
  assert.deepEqual(events().map((event) => event.state), ["outdated_companion", "server_unverified", "ok"]);
  assert.equal(lines.join("").includes(TEST_COMPANION_TOKEN), false);
  assert.equal(lines.join("").includes(key.toString("base64url")), false);
});
