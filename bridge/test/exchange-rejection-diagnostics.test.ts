import assert from "node:assert/strict";
import test from "node:test";

import { createBridgeEnvelope, encodeBridgeEnvelope } from "../src/protocol/bridge-envelope.ts";
import { WatchExchangeRejection, WatchExchangeService } from "../src/service/watch-exchange-service.ts";
import { TestWatchClient } from "./support/watch-client.ts";

const authKey = new Uint8Array(32).fill(7);
const otherKey = new Uint8Array(32).fill(9);
const sessionId = "watch-5e55101a-0000-4000-8000-00000000000a";

function helloEnvelope(key: Uint8Array, sequence = 1, leaseEpoch = 11) {
  return encodeBridgeEnvelope(createBridgeEnvelope({
    messageType: "hello",
    requestId: `req-${sequence}`,
    sessionId,
    sequence,
    leaseEpoch,
    timestamp: "2026-08-14T13:00:00.000Z",
    payload: { watchNonce: "AAAAAAAAAAAAAAAAAAAAAA" },
  }, key));
}

function serviceWith(resolveAuthKey: () => Uint8Array | null, sink: unknown[]) {
  return new WatchExchangeService({
    resolveAuthKey,
    loadSnapshot: () => { throw new Error("unused"); },
    onExchangeRejected: (event) => sink.push(event),
  });
}

test("an unpaired session is reported instead of silently becoming a bare 401", async () => {
  const events: unknown[] = [];
  const service = serviceWith(() => null, events);
  await assert.rejects(() => service.exchange(helloEnvelope(authKey)));
  assert.deepEqual(events, [{ reason: "unpaired_session" }]);
});

test("a bad auth tag is distinguishable from an unpaired session", async () => {
  const events: unknown[] = [];
  const service = serviceWith(() => authKey, events);
  // Signed with a key the Bridge does not hold: exactly what a stale Watch
  // pairing record looks like on the wire.
  await assert.rejects(() => service.exchange(helloEnvelope(otherKey)));
  assert.equal((events[0] as { reason: string }).reason, "authentication_failed");
});

test("a replayed sequence is reported as replay, not as an auth failure", async () => {
  const events: unknown[] = [];
  const service = serviceWith(() => authKey, events);
  await service.exchange(helloEnvelope(authKey, 5));
  await assert.rejects(() => service.exchange(helloEnvelope(authKey, 5)));
  assert.deepEqual(events, [{ reason: "replay_rejected", detail: "sequence=5 leaseEpoch=11" }]);
});

test("a malformed envelope is reported without echoing the body back", async () => {
  const events: unknown[] = [];
  const service = serviceWith(() => authKey, events);
  await assert.rejects(() => service.exchange(new TextEncoder().encode("{not-an-envelope")));
  assert.equal((events[0] as { reason: string }).reason, "malformed_envelope");
});

test("firmware that predates this envelope version is named as such, not as an auth failure", async () => {
  const events: { reason: string; detail?: string }[] = [];
  const service = serviceWith(() => authKey, events as unknown[]);
  // What 1.0.0 firmware sends: same shape, older version, tag under the raw pairing key.
  const legacy = JSON.parse(Buffer.from(helloEnvelope(authKey)).toString("utf8"));
  legacy.protocolVersion = "1.0.0";
  await assert.rejects(() => service.exchange(Buffer.from(JSON.stringify(legacy))), /Update the Watch firmware/u);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.reason, "unsupported_version");
  assert.match(events[0]!.detail!, /version 1\.0\.0: this Bridge speaks 2\.0\.0\. Update the Watch firmware/u);
});

test("diagnostics never carry the session id or the auth key", async () => {
  const events: { reason: string; detail?: string }[] = [];
  const service = serviceWith(() => authKey, events as unknown[]);
  await assert.rejects(() => service.exchange(helloEnvelope(otherKey)));
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(sessionId), false);
  assert.equal(serialized.includes("5e55101a"), false);
});

test("an accepted exchange reports nothing", async () => {
  const events: unknown[] = [];
  const service = serviceWith(() => authKey, events);
  await service.exchange(helloEnvelope(authKey));
  assert.deepEqual(events, []);
});

test("a refused request is a typed rejection; a failure while serving an authenticated Watch is not", async () => {
  // A transport that rate-limits failed attempts needs to tell "this peer did
  // not prove itself" from "the Bridge failed while serving a peer that did".
  const reasons: string[] = [];
  const classify = async (run: () => Promise<unknown>) => {
    try { await run(); reasons.push("ok"); } catch (error) {
      reasons.push(error instanceof WatchExchangeRejection ? error.reason : "internal");
    }
  };
  const now = () => new Date("2026-08-14T13:00:00.000Z");
  const failing = new WatchExchangeService({
    resolveAuthKey: (candidate) => candidate === sessionId ? authKey : null,
    loadSnapshot: () => { throw new Error("snapshot source failed"); },
    now,
  });
  await classify(() => failing.exchange(new TextEncoder().encode("{not-an-envelope")));
  await classify(() => failing.exchange(helloEnvelope(otherKey)));
  const hello = helloEnvelope(authKey, 3);
  await classify(() => failing.exchange(hello));
  await classify(() => failing.exchange(hello));
  const unpaired = new WatchExchangeService({ resolveAuthKey: () => null,
    loadSnapshot: () => { throw new Error("unused"); } });
  await classify(() => unpaired.exchange(helloEnvelope(authKey)));
  assert.deepEqual(reasons,
    ["malformed_envelope", "authentication_failed", "ok", "replay_rejected", "unpaired_session"]);

  // A later transport lease than the hellos above, so its sequence starts over.
  const watch = new TestWatchClient(failing, { authKey, sessionId, leaseEpoch: 12,
    timestamp: "2026-08-14T13:00:00.000Z" });
  let thrown: unknown;
  await watch.hello().then(() => watch.send("snapshot.request", {})).catch((error) => { thrown = error; });
  assert.ok(thrown instanceof Error);
  assert.equal(thrown instanceof WatchExchangeRejection, false);
  assert.match((thrown as Error).message, /snapshot source failed/u);
});
