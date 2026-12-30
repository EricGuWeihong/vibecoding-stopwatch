import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import {
  createBridgeEnvelope,
  canonicalizeBridgeJson,
  decodeBridgeEnvelope,
  encodeBridgeEnvelope,
  EnvelopeReplayGuard,
} from "../src/protocol/bridge-envelope.ts";
import { AuthenticatedWatchSession } from "../src/transport/authenticated-session.ts";
import { createInMemoryTransportPair } from "../src/transport/transport-adapter.ts";

const key = new Uint8Array(32).fill(0x5a);
const input = {
  messageType: "snapshot" as const,
  requestId: "snapshot-1",
  sessionId: "watch-02-00-00-00-00-01",
  sequence: 1,
  leaseEpoch: 2,
  timestamp: "2026-08-11T12:00:00.000Z",
  payload: { providers: { claude: 3, codex: 2 }, tasks: ["one"] },
};

test("authenticated envelope round-trips canonical JSON payloads", () => {
  const envelope = createBridgeEnvelope(input, key);
  const decoded = decodeBridgeEnvelope(encodeBridgeEnvelope(envelope), key);
  assert.deepEqual(decoded, envelope);
  assert.ok(envelope.payloadLength > 0);
});

test("canonical JSON and HMAC vector are stable across the desktop and ESP32 implementations", () => {
  const value = { z: null, providers: { claude: 3, codex: 2 }, ratio: 0.42, tasks: ["one", true], escaped: "a\nb\"c", a: 1 };
  assert.equal(canonicalizeBridgeJson(value),
    "{\"a\":1,\"escaped\":\"a\\nb\\\"c\",\"providers\":{\"claude\":3,\"codex\":2},\"ratio\":0.42,\"tasks\":[\"one\",true],\"z\":null}");
  // Tag under HKDF(key, "vibecoding/v2/envelope-mac"), with and without a session nonce.
  assert.equal(createBridgeEnvelope({ ...input, payload: value }, key).authTag,
    "pNnPF0PaL_vdttZLm4STU9kCs_mM8txvyYtLiB37jzM");
  assert.equal(createBridgeEnvelope({ ...input, payload: value, sessionNonce: "AAECAwQFBgcICQoLDA0ODw" }, key).authTag,
    "a0qkrDUC-rM6GSLFmBJaaS5aNSggqVt-rdlsw9r94no");
});

test("the session nonce is covered by the tag and cannot be added, removed or swapped", () => {
  const bound = createBridgeEnvelope({ ...input, sessionNonce: "AAECAwQFBgcICQoLDA0ODw" }, key);
  assert.deepEqual(decodeBridgeEnvelope(encodeBridgeEnvelope(bound), key), bound);
  const { sessionNonce: _removed, ...stripped } = bound;
  assert.throws(() => decodeBridgeEnvelope(encodeBridgeEnvelope(stripped as never), key), /authentication/);
  assert.throws(() => decodeBridgeEnvelope(
    encodeBridgeEnvelope({ ...bound, sessionNonce: "EBESExQVFhcYGRobHB0eHw" }), key), /authentication/);
  const unbound = createBridgeEnvelope(input, key);
  assert.throws(() => decodeBridgeEnvelope(
    encodeBridgeEnvelope({ ...unbound, sessionNonce: "AAECAwQFBgcICQoLDA0ODw" }), key), /authentication/);
  assert.throws(() => createBridgeEnvelope({ ...input, sessionNonce: "too-short" }, key), /sessionNonce/);
});

test("the pairing key itself no longer verifies an envelope, and 1.0.0 is refused by version", () => {
  const envelope = createBridgeEnvelope(input, key);
  // What the tag would be if the pairing key were still the HMAC key.
  const legacyTag = createHmac("sha256", key).update([
    envelope.protocolVersion, envelope.messageType, envelope.requestId, envelope.sessionId, "",
    String(envelope.sequence), String(envelope.leaseEpoch), envelope.timestamp,
    String(envelope.payloadLength), canonicalizeBridgeJson(envelope.payload),
  ].join("\n")).digest("base64url");
  assert.notEqual(envelope.authTag, legacyTag);
  assert.throws(() => decodeBridgeEnvelope(encodeBridgeEnvelope({ ...envelope, authTag: legacyTag }), key),
    /authentication/);
  assert.throws(() => decodeBridgeEnvelope(
    encodeBridgeEnvelope({ ...envelope, protocolVersion: "1.0.0" as never }), key),
    /version 1\.0\.0: this Bridge speaks 2\.0\.0\. Update the Watch firmware/u);
});

test("authenticated envelope rejects tampering and oversized input", () => {
  const envelope = createBridgeEnvelope(input, key);
  const tampered = { ...envelope, payload: { ...envelope.payload, tasks: ["changed"] } };
  assert.throws(() => decodeBridgeEnvelope(encodeBridgeEnvelope(tampered), key), /payload length|authentication/);
  assert.throws(() => decodeBridgeEnvelope(new Uint8Array(65_537), key), /size limit/);
});

test("replay guard rejects duplicate and out-of-order sequence values", () => {
  const guard = new EnvelopeReplayGuard();
  const first = createBridgeEnvelope(input, key);
  const second = createBridgeEnvelope({ ...input, sequence: 2 }, key);
  assert.equal(guard.accept(first), true);
  assert.equal(guard.accept(first), false);
  assert.equal(guard.accept(second), true);
  assert.equal(guard.accept(first), false);
});

test("a monotonic lease epoch permits sequence restart but rejects an old boot", () => {
  const guard = new EnvelopeReplayGuard();
  const oldBoot = createBridgeEnvelope({ ...input, sequence: 9, leaseEpoch: 2 }, key);
  const newBoot = createBridgeEnvelope({ ...input, sequence: 1, leaseEpoch: 3 }, key);
  assert.equal(guard.accept(oldBoot), true);
  assert.equal(guard.accept(newBoot), true);
  assert.equal(guard.accept(oldBoot), false);
  assert.equal(guard.accept(createBridgeEnvelope({ ...input, sequence: 2, leaseEpoch: 3 }, key)), true);
});

test("transport-neutral authenticated session fragments and reassembles messages", async () => {
  const [bridgeTransport, watchTransport] = createInMemoryTransportPair(80);
  const bridge = new AuthenticatedWatchSession({
    sessionId: input.sessionId,
    authKey: key,
    transport: bridgeTransport,
    now: () => new Date(input.timestamp),
  });
  const watch = new AuthenticatedWatchSession({
    sessionId: input.sessionId,
    authKey: key,
    transport: watchTransport,
    now: () => new Date(input.timestamp),
  });
  bridge.start();
  watch.start();
  const received: unknown[] = [];
  watch.onEnvelope((envelope) => received.push(envelope.payload));

  await bridge.send("snapshot", input.requestId, input.payload);
  assert.deepEqual(received, [input.payload]);
  await bridge.close();
  await watch.close();
});
