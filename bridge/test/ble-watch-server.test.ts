import assert from "node:assert/strict";
import test from "node:test";

import { BleWatchServer } from "../src/transport/ble-watch-server.ts";
import { createInMemoryTransportPair, type TransportAdapter } from "../src/transport/transport-adapter.ts";
import { encodeBleSecureRecord, decodeBleSecureRecord } from "../src/transport/ble-secure-record.ts";
import { BleWatchHandshake, isBleHandshakeMessage, type BleSessionKeys } from "../src/transport/ble-session.ts";
import { FragmentReassembler, fragmentMessage } from "../src/protocol/fragment.ts";
import { WatchExchangeService } from "../src/service/watch-exchange-service.ts";
import { createBridgeEnvelope, decodeBridgeEnvelope, encodeBridgeEnvelope } from "../src/protocol/bridge-envelope.ts";

const key = new Uint8Array(32).fill(0x4d);
const watchNonce = "AAAAAAAAAAAAAAAAAAAAAA";

function exchangeService() {
  return new WatchExchangeService({
    resolveAuthKey: (sessionId) => sessionId === "watch-session" ? key : null,
    loadSnapshot: async () => ({ schemaVersion: 1 } as never),
  });
}

function helloEnvelope(requestId: string, sequence: number, leaseEpoch: number): Uint8Array {
  return encodeBridgeEnvelope(createBridgeEnvelope({ messageType: "hello", requestId,
    sessionId: "watch-session", sequence, leaseEpoch,
    timestamp: "2026-08-14T00:00:00.000Z", payload: { watchNonce } }, key));
}

/** The Watch end of one BLE link: fragments out, whole messages in, in order. */
class WatchLink {
  readonly #transport: TransportAdapter;
  readonly #reassembler = new FragmentReassembler();
  readonly #inbox: Uint8Array[] = [];
  #waiting: ((message: Uint8Array) => void) | null = null;
  #messageId = 100;
  keys: BleSessionKeys | null = null;
  #sendCounter = 0n;
  #receiveCounter = 0n;

  constructor(transport: TransportAdapter) {
    this.#transport = transport;
    transport.onFrame((frame) => {
      const message = this.#reassembler.push(frame);
      if (!message) return;
      if (this.#waiting) { const deliver = this.#waiting; this.#waiting = null; deliver(message); }
      else this.#inbox.push(message);
    });
  }

  get pending(): number { return this.#inbox.length; }

  async sendMessage(message: Uint8Array): Promise<void> {
    for (const frame of fragmentMessage(this.#messageId++, message, this.#transport.maxFrameBytes)) {
      await this.#transport.send(frame);
    }
  }

  nextMessage(): Promise<Uint8Array> {
    const queued = this.#inbox.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => { this.#waiting = resolve; });
  }

  async authenticate(authKey: Uint8Array = key): Promise<void> {
    const handshake = new BleWatchHandshake(authKey);
    await this.sendMessage(handshake.hello);
    const { watchFinished, keys } = handshake.finish(await this.nextMessage());
    await this.sendMessage(watchFinished);
    this.keys = keys;
    this.#sendCounter = 0n;
    this.#receiveCounter = 0n;
  }

  seal(plaintext: Uint8Array): Uint8Array {
    return encodeBleSecureRecord(plaintext, this.keys!.watchToBridge, "watch-to-bridge", ++this.#sendCounter);
  }

  async exchange(plaintext: Uint8Array): Promise<Uint8Array> {
    await this.sendMessage(this.seal(plaintext));
    const opened = decodeBleSecureRecord(await this.nextMessage(), this.keys!.bridgeToWatch,
      "bridge-to-watch", this.#receiveCounter);
    this.#receiveCounter = opened.counter;
    return opened.plaintext;
  }
}

function linkedServer(frameBytes = 48) {
  const [watch, bridge] = createInMemoryTransportPair(frameBytes);
  const outcomes: string[] = [];
  const server = new BleWatchServer({ transport: bridge, authKey: key, exchangeService: exchangeService(),
    onExchangeAuthenticated: () => outcomes.push("authenticated"),
    onExchangeRejected: () => outcomes.push("rejected") });
  server.start();
  return { link: new WatchLink(watch), server, outcomes };
}

async function silencingStderr<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as never;
  try { return { result: await run(), lines }; } finally { process.stderr.write = original; }
}

test("BLE data plane authenticates the link, then reuses records, fragmentation and Watch Exchange", async () => {
  const { link, server, outcomes } = linkedServer();
  await link.authenticate();
  const decoded = decodeBridgeEnvelope(await link.exchange(helloEnvelope("ble-hello", 1, 9)), key);
  assert.equal(decoded.messageType, "hello.ack");
  assert.equal(decoded.requestId, "ble-hello");
  assert.equal(decoded.leaseEpoch, 9);
  assert.deepEqual(outcomes, ["authenticated"]);
  await server.close();
});

test("nothing but a handshake is accepted, or buffered, before the link is authenticated", async () => {
  const { link, server, outcomes } = linkedServer();
  const { lines } = await silencingStderr(async () => {
    // A well-formed envelope in the clear, as a peer without the key would send it.
    await link.sendMessage(helloEnvelope("no-handshake", 1, 9));
    // A record under a key the Bridge never agreed to.
    await link.sendMessage(encodeBleSecureRecord(helloEnvelope("no-handshake", 2, 9),
      Buffer.alloc(32, 1), "watch-to-bridge", 1n));
  });
  assert.equal(link.pending, 0);
  // Each message is refused once, at its first frame: the declared length alone
  // exceeds a handshake, so the rest is never collected.
  assert.deepEqual(outcomes, ["rejected", "rejected"]);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /BLE link is not authenticated/u);
  assert.match(lines[1]!, /before the link handshake/u);
  await server.close();
});

test("a version 1 record from old firmware is rejected with an update hint", async () => {
  const { link, server } = linkedServer();
  const legacy = Buffer.concat([Buffer.from("5643423101010000000102030405060708090a0b00000016", "hex"),
    Buffer.alloc(22 + 16, 0xee)]);
  const { lines } = await silencingStderr(() => link.sendMessage(legacy));
  assert.match(lines.join(""), /update the Watch firmware/u);
  assert.equal(link.pending, 0);
  await server.close();
});

test("a peer without the pairing key cannot finish the handshake", async () => {
  const { link, server, outcomes } = linkedServer();
  const { lines } = await silencingStderr(async () => {
    const rogue = new BleWatchHandshake(new Uint8Array(32).fill(0x11));
    await link.sendMessage(rogue.hello);
    const bridgeHello = await link.nextMessage();
    assert.equal(isBleHandshakeMessage(bridgeHello), true);
    assert.throws(() => rogue.finish(bridgeHello), /authentication failed/);
    await link.sendMessage(Buffer.concat([Buffer.from("5643483203000000", "hex"), Buffer.alloc(32, 9)]));
    // Still no record keys: an envelope is refused exactly as before the handshake.
    await link.sendMessage(helloEnvelope("after-failed-handshake", 1, 9));
  });
  assert.match(lines.join(""), /BLE handshake authentication failed/u);
  assert.equal(link.pending, 0);
  assert.deepEqual(outcomes, ["rejected", "rejected"]);
  await server.close();
});

test("a captured record is not accepted twice, nor on the next link", async () => {
  const { link, server, outcomes } = linkedServer();
  await link.authenticate();
  const captured = link.seal(helloEnvelope("captured", 1, 9));
  await link.sendMessage(captured);
  assert.equal(decodeBridgeEnvelope(decodeBleSecureRecord(await link.nextMessage(), link.keys!.bridgeToWatch,
    "bridge-to-watch", 0n).plaintext, key).requestId, "captured");

  const { lines } = await silencingStderr(async () => {
    await link.sendMessage(captured);                 // same link
    await link.authenticate();                        // the Watch reconnected: new keys
    await link.sendMessage(captured);                 // next link
  });
  assert.match(lines[0]!, /replay rejected/u);
  assert.equal(lines.length, 2);
  assert.equal(link.pending, 0);
  assert.deepEqual(outcomes, ["authenticated", "rejected", "rejected"]);
  // The reconnected link itself works.
  const decoded = decodeBridgeEnvelope(await link.exchange(helloEnvelope("after-reconnect", 2, 9)), key);
  assert.equal(decoded.requestId, "after-reconnect");
  await server.close();
});

test("a handshake left unfinished past its deadline cannot be completed later", async () => {
  const [watch, bridge] = createInMemoryTransportPair(48);
  let clock = 1_000;
  const server = new BleWatchServer({ transport: bridge, authKey: key, exchangeService: exchangeService(),
    handshakeTimeoutMs: 15_000, now: () => clock });
  server.start();
  const link = new WatchLink(watch);
  const handshake = new BleWatchHandshake(key);
  await link.sendMessage(handshake.hello);
  const { watchFinished } = handshake.finish(await link.nextMessage());
  clock += 15_001;
  const { lines } = await silencingStderr(() => link.sendMessage(watchFinished));
  assert.match(lines.join(""), /handshake timed out/u);
  await server.close();
});

test("BLE server clears a malformed message and accepts the next authenticated exchange", async () => {
  const { link, server, outcomes } = linkedServer();
  await link.authenticate();
  // Complete one syntactically fragmented but unauthenticated secure record.
  //
  // The rejection must NOT reach the transport. It used to, and the native BLE
  // adapter reads a failed frame handler as a broken helper: it killed the
  // helper process, which dropped the link, which abandoned the next message,
  // which failed the same way on reconnect. The Watch was disconnected every few
  // seconds and no voice chunk ever finished uploading.
  await silencingStderr(() => link.sendMessage(new Uint8Array(40).fill(0xff)));

  const decoded = decodeBridgeEnvelope(await link.exchange(helloEnvelope("after-malformed", 1, 1)), key);
  assert.equal(decoded.requestId, "after-malformed");
  assert.deepEqual(outcomes, ["rejected", "authenticated"]);
  await server.close();
});

test("BLE server recovers when a message is abandoned mid-upload", async () => {
  const [watch, bridge] = createInMemoryTransportPair(48);
  const server = new BleWatchServer({ transport: bridge, authKey: key, exchangeService: exchangeService() });
  server.start();
  const link = new WatchLink(watch);
  await link.authenticate();

  // The link drops part way through an upload: the first fragment arrives and
  // the rest never does. The reassembler outlives the native helper, so that
  // remnant used to sit pending forever and every later message tripped the
  // one-message limit with "Too many fragmented messages are pending" - the
  // error that then killed the link again.
  const abandoned = fragmentMessage(11, link.seal(new Uint8Array(120).fill(0xab)), 48);
  assert.ok(abandoned.length > 1, "the abandoned message must span several frames");
  await watch.send(abandoned[0]!);

  // The very next message must succeed, with no intervening error. After a real
  // drop that is the handshake of the new connection.
  await link.authenticate();
  const decoded = decodeBridgeEnvelope(await link.exchange(helloEnvelope("after-abandoned", 1, 3)), key);
  assert.equal(decoded.requestId, "after-abandoned");
  await server.close();
});
