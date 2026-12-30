import assert from "node:assert/strict";
import test from "node:test";

import { decodeBridgeEnvelope } from "../src/protocol/bridge-envelope.ts";
import { isWatchCommand } from "../src/protocol/watch-command.ts";
import { WatchExchangeService } from "../src/service/watch-exchange-service.ts";

// Envelopes exactly as the firmware emits them. The host fixture
// firmware/vibecoding-stopwatch/tests/watch_bridge_envelope_session_test.cpp
// builds the firmware's envelope code against real mbedTLS and asserts that it
// produces these bytes; this test asserts that the Bridge accepts them. The
// opposite direction (Bridge output decoded by the firmware) is pinned in that
// fixture. Pairing key: 0x5a * 32.
const authKey = new Uint8Array(32).fill(0x5a);
const sessionId = "watch-00000000-0000-4000-8000-000000000001";
const firmware = {
  hello: String.raw`{"protocolVersion":"2.0.0","messageType":"hello","requestId":"hello-7-1","sessionId":"watch-00000000-0000-4000-8000-000000000001","sequence":1,"leaseEpoch":7,"timestamp":"1970-01-01T00:00:42.000Z","payloadLength":39,"payload":{"watchNonce":"AAECAwQFBgcICQoLDA0ODw"},"authTag":"DfJZ6jIrn4xjrmF79WPNdPPQzrdZDVSOP-4746L2r3k"}`,
  command: String.raw`{"protocolVersion":"2.0.0","messageType":"command","requestId":"command-7-2","sessionId":"watch-00000000-0000-4000-8000-000000000001","sessionNonce":"EBESExQVFhcYGRobHB0eHw","sequence":2,"leaseEpoch":7,"timestamp":"2026-08-11T12:00:01.000Z","payloadLength":214,"payload":{"protocolVersion":"0.1.0-m0","commandId":"command-7-2","createdAt":"2026-08-11T12:00:01.000Z","target":{"hostId":"work-pc","provider":"claude","sessionId":"claude","leaseEpoch":17},"action":"desktop.input.submit"},"authTag":"uR7DNYRFdSlFQ1_Kepv8JbORY0ftwqOCjNDW6p_9IkE"}`,
  snapshot: String.raw`{"protocolVersion":"2.0.0","messageType":"snapshot.request","requestId":"snapshot-7-4","sessionId":"watch-00000000-0000-4000-8000-000000000001","sessionNonce":"EBESExQVFhcYGRobHB0eHw","sequence":4,"leaseEpoch":7,"timestamp":"2026-08-11T12:00:04.000Z","payloadLength":2,"payload":{},"authTag":"wVLTjZ2I4-iQhz2MpLkjWRvLUpbKxkKf3BU3eQCQb8c"}`,
  voice: String.raw`{"protocolVersion":"2.0.0","messageType":"voice.status","requestId":"voice-7-3","sessionId":"watch-00000000-0000-4000-8000-000000000001","sessionNonce":"EBESExQVFhcYGRobHB0eHw","sequence":3,"leaseEpoch":7,"timestamp":"2026-08-11T12:00:03.000Z","payloadLength":58,"payload":{"type":"voice.status","voiceSessionId":"voice-session-1"},"authTag":"6FZUSwhr-6WWv6uV_MEvYdmJ51aQQeuf4qt17pEM01k"}`,
  followUp: String.raw`{"protocolVersion":"2.0.0","messageType":"command","requestId":"command-7-5","sessionId":"watch-00000000-0000-4000-8000-000000000001","sessionNonce":"EBESExQVFhcYGRobHB0eHw","sequence":5,"leaseEpoch":7,"timestamp":"2026-08-11T12:00:05.000Z","payloadLength":248,"payload":{"protocolVersion":"0.1.0-m0","commandId":"command-7-5","createdAt":"2026-08-11T12:00:05.000Z","target":{"hostId":"work-pc","provider":"claude","sessionId":"claude","leaseEpoch":17},"action":"desktop.input.clear","voiceSessionId":"voice-session-1"},"authTag":"CeJtDHzJUo-g_jTi65hQaiO9YdtEG9hlHhQCrOX2zDU"}`,
};
const bytes = (text: string) => new TextEncoder().encode(text);

test("the Bridge authenticates every envelope kind the firmware emits", () => {
  const hello = decodeBridgeEnvelope(bytes(firmware.hello), authKey);
  assert.equal(hello.messageType, "hello");
  assert.equal(hello.sessionNonce, undefined);
  assert.deepEqual(hello.payload, { watchNonce: "AAECAwQFBgcICQoLDA0ODw" });

  const command = decodeBridgeEnvelope(bytes(firmware.command), authKey);
  assert.equal(command.sessionNonce, "EBESExQVFhcYGRobHB0eHw");
  assert.equal(command.requestId, "command-7-2");
  assert.equal(isWatchCommand(command.payload), true);
  // The command carries the envelope's own timestamp, which is what lets the
  // Bridge hold a command to the same freshness window as its envelope.
  assert.equal((command.payload as { createdAt: string }).createdAt, command.timestamp);

  // Reset and Enter name the dictation they belong to.
  const followUp = decodeBridgeEnvelope(bytes(firmware.followUp), authKey);
  assert.equal(isWatchCommand(followUp.payload), true);
  assert.equal((followUp.payload as { action: string }).action, "desktop.input.clear");
  assert.equal((followUp.payload as { voiceSessionId: string }).voiceSessionId, "voice-session-1");

  const snapshot = decodeBridgeEnvelope(bytes(firmware.snapshot), authKey);
  assert.equal(snapshot.messageType, "snapshot.request");
  assert.equal(snapshot.sessionNonce, command.sessionNonce);
  const voice = decodeBridgeEnvelope(bytes(firmware.voice), authKey);
  assert.equal(voice.messageType, "voice.status");
  assert.equal(voice.sessionNonce, command.sessionNonce);

  // A different pairing key does not verify any of them.
  const otherKey = new Uint8Array(32).fill(0x5b);
  for (const envelope of Object.values(firmware)) {
    assert.throws(() => decodeBridgeEnvelope(bytes(envelope), otherKey), /authentication/);
  }
});

test("the firmware hello opens a session even though its clock was never set", async () => {
  const rejected: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: (candidate) => candidate === sessionId ? authKey : null,
    loadSnapshot: () => { throw new Error("unused"); },
    onExchangeRejected: (event) => rejected.push(event.reason),
    now: () => new Date("2026-08-11T12:00:00.000Z"),
  });
  // The recorded hello is stamped 1970-01-01T00:00:42Z.
  const ack = decodeBridgeEnvelope(await service.exchange(bytes(firmware.hello)), authKey);
  assert.equal(ack.messageType, "hello.ack");
  assert.equal(ack.requestId, "hello-7-1");
  const payload = ack.payload as { watchNonce: string; sessionNonce: string; bridgeTime: number };
  assert.equal(payload.watchNonce, "AAECAwQFBgcICQoLDA0ODw");
  assert.equal(payload.bridgeTime, 1786449600);
  assert.deepEqual(rejected, []);

  // The recorded command was signed for another session's nonce: the Bridge
  // authenticates it, refuses to run it, and says so in a signed error.
  const refused = decodeBridgeEnvelope(await service.exchange(bytes(firmware.command)), authKey);
  assert.equal(refused.messageType, "error");
  assert.deepEqual(refused.payload,
    { code: "session_required", request: decodeBridgeEnvelope(bytes(firmware.command), authKey).authTag });
  assert.notEqual(payload.sessionNonce, "EBESExQVFhcYGRobHB0eHw");
  assert.deepEqual(rejected, ["session_required"]);
});
