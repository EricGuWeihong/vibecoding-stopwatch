import assert from "node:assert/strict";
import test from "node:test";

import {
  bleHandshakeConstants,
  bleHandshakeMessageKind,
  BleWatchHandshake,
  isBleHandshakeMessage,
  respondToBleWatchHello,
} from "../src/transport/ble-session.ts";
import { vibeCodingBleContract } from "../src/transport/ble-contract.ts";

const key = new Uint8Array(32).fill(0x5a);
const bytes = (start: number, length: number) => Uint8Array.from({ length }, (_, index) => start + index);
const watchSeams = { nonceForTest: bytes(0x00, 16), ephemeralSecretForTest: bytes(0x20, 32) };
const bridgeSeams = { nonceForTest: bytes(0x10, 16), ephemeralSecretForTest: bytes(0x40, 32) };

// Byte-exact vector shared with the firmware host fixture
// (tests/watch_bridge_session_crypto_test.cpp), which runs the mbedTLS
// implementation against these same inputs.
const vector = {
  watchHello: "5643483201000000000102030405060708090a0b0c0d0e0f" +
    "358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254",
  bridgeHello: "5643483202000000101112131415161718191a1b1c1d1e1f" +
    "79a631eede1bf9c98f12032cdeadd0e7a079398fc786b88cc846ec89af85a51a" +
    "2d3b830c28729dd04f9be4fbbf66980339e822ff2e5312dc457dc8b8fdff79a1",
  watchFinished: "5643483203000000" + "7f894304a06eda39e9e223237c836d74d0e08d8548f27cd12713838ffb418294",
  watchToBridge: "c2f384fc4928c808da64e02a6293b55a9d75598c184f503d77b02ce055dcf1ca",
  bridgeToWatch: "f96a64f2d848ff68909ba79be6395d4e8f15119cc77ef9c897c6c0455bda0480",
};

test("BLE handshake matches the firmware golden vector and yields one key per direction", () => {
  const watch = new BleWatchHandshake(key, watchSeams);
  assert.equal(watch.hello.toString("hex"), vector.watchHello);
  const { bridgeHello, pending } = respondToBleWatchHello(watch.hello, key, bridgeSeams);
  assert.equal(bridgeHello.toString("hex"), vector.bridgeHello);
  const { watchFinished, keys } = watch.finish(bridgeHello);
  assert.equal(watchFinished.toString("hex"), vector.watchFinished);
  const bridgeKeys = pending.complete(watchFinished);
  assert.equal(keys.watchToBridge.toString("hex"), vector.watchToBridge);
  assert.equal(keys.bridgeToWatch.toString("hex"), vector.bridgeToWatch);
  assert.deepEqual(bridgeKeys, keys);
  assert.notDeepEqual(keys.watchToBridge, keys.bridgeToWatch);
  assert.throws(() => pending.complete(watchFinished), /already completed/);
});

test("every handshake message fits the pre-authentication buffer", () => {
  assert.equal(bleHandshakeConstants.watchHelloBytes, 56);
  assert.equal(bleHandshakeConstants.bridgeHelloBytes, 88);
  assert.equal(bleHandshakeConstants.watchFinishedBytes, 40);
  assert.ok(bleHandshakeConstants.bridgeHelloBytes <= vibeCodingBleContract.maximumHandshakeBytes);
});

test("each link gets fresh keys even for the same pairing", () => {
  const first = new BleWatchHandshake(key);
  const second = new BleWatchHandshake(key);
  const firstKeys = first.finish(respondToBleWatchHello(first.hello, key).bridgeHello).keys;
  const secondKeys = second.finish(respondToBleWatchHello(second.hello, key).bridgeHello).keys;
  assert.notDeepEqual(firstKeys.watchToBridge, secondKeys.watchToBridge);
  assert.notDeepEqual(firstKeys.bridgeToWatch, secondKeys.bridgeToWatch);
});

test("a peer without the pairing key authenticates in neither direction", () => {
  const stranger = new Uint8Array(32).fill(0x11);
  // A rogue central answering the Watch: the Watch rejects the Bridge's tag.
  const watch = new BleWatchHandshake(key);
  assert.throws(() => watch.finish(respondToBleWatchHello(watch.hello, stranger).bridgeHello),
    /authentication failed/);
  // A rogue peripheral advertising the Watch's name: the Bridge rejects its tag.
  const rogue = new BleWatchHandshake(stranger);
  const { bridgeHello, pending } = respondToBleWatchHello(rogue.hello, key);
  const forged = Buffer.concat([Buffer.from("5643483203000000", "hex"), Buffer.alloc(32, 7)]);
  assert.throws(() => pending.complete(forged), /authentication failed/);
  assert.throws(() => rogue.finish(bridgeHello), /authentication failed/);
});

test("messages from an earlier handshake do not fit a later one", () => {
  const earlier = new BleWatchHandshake(key, watchSeams);
  const earlierAnswer = respondToBleWatchHello(earlier.hello, key, bridgeSeams);
  const earlierFinished = earlier.finish(earlierAnswer.bridgeHello).watchFinished;

  // Replaying the recorded watch-hello and watch-finished at a Bridge that
  // answers with a fresh nonce and key.
  const replayTarget = respondToBleWatchHello(earlier.hello, key);
  assert.throws(() => replayTarget.pending.complete(earlierFinished), /authentication failed/);
  // Replaying the recorded bridge-hello at a Watch that sent a fresh hello.
  const later = new BleWatchHandshake(key);
  assert.throws(() => later.finish(earlierAnswer.bridgeHello), /authentication failed/);
});

test("a tampered transcript, a low-order key and malformed messages are refused", () => {
  const watch = new BleWatchHandshake(key, watchSeams);
  const { bridgeHello } = respondToBleWatchHello(watch.hello, key, bridgeSeams);
  const flipped = Buffer.from(bridgeHello);
  flipped[10] ^= 1;  // the Bridge nonce
  assert.throws(() => watch.finish(flipped), /authentication failed/);

  const lowOrder = Buffer.from(watch.hello);
  lowOrder.fill(0, 24);
  assert.throws(() => respondToBleWatchHello(lowOrder, key), /key agreement failed/);

  assert.equal(isBleHandshakeMessage(Buffer.from("VCB2 not a handshake")), false);
  assert.equal(bleHandshakeMessageKind(watch.hello), "watch-hello");
  assert.equal(bleHandshakeMessageKind(bridgeHello), "bridge-hello");
  assert.throws(() => bleHandshakeMessageKind(watch.hello.subarray(0, 55)), /Invalid BLE handshake/);
  assert.throws(() => respondToBleWatchHello(bridgeHello, key), /watch-hello/);
  const reserved = Buffer.from(watch.hello);
  reserved[6] = 1;
  assert.throws(() => bleHandshakeMessageKind(reserved), /header/);
});
