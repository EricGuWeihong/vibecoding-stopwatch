import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createConnection, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import {
  CODEX_DESKTOP_IPC_ENDPOINT, DESKTOP_IPC_MAX_FRAME_BYTES, DESKTOP_IPC_MAX_PENDING_REQUESTS,
  DESKTOP_IPC_VERSIONS, DesktopIpcClient, type DesktopIpcClientOptions,
} from "../src/providers/codex/desktop-ipc-client.ts";

type Frame = Record<string, unknown>;
const CLIENT_ID = "5e551017-0000-4000-8000-000000000007";
const OWNER_ID = "5e551018-0000-4000-8000-000000000008";

function encode(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  const result = Buffer.alloc(payload.length + 4);
  result.writeUInt32LE(payload.length, 0);
  payload.copy(result, 4);
  return result;
}

function success(request: Frame, result: unknown = {}, owner = OWNER_ID): Frame {
  return { type: "response", requestId: request.requestId, resultType: "success", method: request.method,
    handledByClientId: owner, result };
}

function stateEvent(change: Frame, targets?: string[]): Frame {
  return { type: "broadcast", method: "thread-stream-state-changed", version: 11,
    sourceClientId: OWNER_ID, targetClientIds: targets,
    params: { hostId: "local", conversationId: "offline-fixture", change } };
}

interface FixtureOptions {
  readonly initialize?: (message: Frame, peer: Socket) => void;
  readonly client?: Omit<DesktopIpcClientOptions, "endpoint">;
  readonly localPipe?: boolean;
  readonly connectedSocket?: boolean;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const events = new EventEmitter();
  const frames: Frame[] = [];
  const lengths: number[] = [];
  const sockets = new Set<Socket>();
  let peer!: Socket;
  let connections = 0;
  const server = createServer((socket) => {
    peer = socket;
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const length = buffer.readUInt32LE(0);
        const frame = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")) as Frame;
        buffer = buffer.subarray(4 + length);
        frames.push(frame);
        lengths.push(length);
        events.emit("frame");
        if (frame.method === "initialize") {
          if (options.initialize) options.initialize(frame, socket);
          else socket.write(encode(success(frame, { clientId: CLIENT_ID }, CLIENT_ID)));
        }
      }
    });
  });
  if (options.localPipe) {
    const id = randomUUID();
    server.listen(process.platform === "win32" ? `\\\\.\\pipe\\vibe-codex-ipc-test-${id}` : join(tmpdir(), `vibe-ipc-${id}.sock`));
  } else server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address);
  const endpoint = typeof address === "string" ? address : { host: "127.0.0.1", port: address.port };
  let clientSocket: Socket | undefined;
  if (options.connectedSocket) {
    clientSocket = typeof endpoint === "string" ? createConnection(endpoint) : createConnection(endpoint);
    await once(clientSocket, "connect");
  }
  const client = new DesktopIpcClient({ endpoint, requestTimeoutMs: 1_000, clientSocket, ...options.client });
  t.after(async () => {
    client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const ready = client.connect();
  // Handshake failure tests attach their assertions after receiving the fixture.
  void ready.catch(() => {});
  async function take(predicate: (frame: Frame) => boolean = () => true): Promise<Frame> {
    const existing = frames.findIndex(predicate);
    if (existing !== -1) return frames.splice(existing, 1)[0]!;
    return await new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => { events.off("frame", receive); reject(new Error("Fixture frame timeout")); }, 2_000);
      const receive = () => {
        const index = frames.findIndex(predicate);
        if (index === -1) return;
        clearTimeout(timer);
        events.off("frame", receive);
        resolve(frames.splice(index, 1)[0]!);
      };
      events.on("frame", receive);
    });
  }
  return { client, ready, take, frames, lengths, get peer() { return peer; }, get connections() { return connections; } };
}

test("Desktop IPC contract pins the existing Windows endpoint, versions, and Bridge bounds", () => {
  assert.equal(CODEX_DESKTOP_IPC_ENDPOINT, "\\\\.\\pipe\\codex-ipc");
  assert.equal(DESKTOP_IPC_MAX_FRAME_BYTES, 8_388_608);
  assert.equal(DESKTOP_IPC_MAX_PENDING_REQUESTS, 32);
  assert.deepEqual(DESKTOP_IPC_VERSIONS, {
    "thread-owner-discovery": 1, "thread-stream-following-changed": 1, "thread-stream-state-changed": 11,
    "thread-follower-command-approval-decision": 1, "thread-follower-file-approval-decision": 1,
  });
});

test("connect sends the verified initialize tag/source and learns the router UUID without a prefix", async (t) => {
  const f = await fixture(t);
  assert.equal(f.client.connect(), f.ready);
  await f.ready;
  const initial = await f.take();
  assert.equal(initial.type, "request");
  assert.match(String(initial.requestId), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(initial.sourceClientId, "initializing-client");
  assert.equal(initial.version, 0);
  assert.equal(initial.method, "initialize");
  assert.deepEqual(initial.params, { clientType: "desktop" });
  assert.equal(initial.targetClientId, undefined);
  assert.equal(f.client.clientId, CLIENT_ID);
  await f.client.connect();
  assert.equal(f.connections, 1);
});

test("request keeps the whole wire response, exact method/target/version, and UTF-8 byte length", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  for (const method of ["thread-owner-discovery", "thread-follower-command-approval-decision", "thread-follower-file-approval-decision"]) {
    const params = { conversationId: "offline-fixture", label: "审批😀汉字" };
    const response = f.client.request(method, params, { targetClientId: OWNER_ID, timeoutMs: 750 });
    const frame = await f.take();
    assert.deepEqual(frame.params, params);
    assert.equal(frame.version, 1);
    assert.equal(frame.sourceClientId, CLIENT_ID);
    assert.equal(frame.targetClientId, OWNER_ID);
    assert.equal(frame.timeoutMs, 750);
    assert.equal(f.lengths.at(-1), Buffer.byteLength(JSON.stringify(frame), "utf8"));
    const wire = success(frame, { accepted: true });
    f.peer.write(encode(wire));
    assert.deepEqual(await response, wire);
  }
  const response = f.client.request("fixture-method", {}, { version: 7 });
  const frame = await f.take();
  assert.equal(frame.version, 7);
  f.peer.write(encode(success(frame, null)));
  assert.equal((await response).result, null);
});

test("broadcast uses exact wire fields and an empty target list sends nothing", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  f.client.broadcast("thread-stream-following-changed", { following: true }, 1, [OWNER_ID]);
  assert.deepEqual(await f.take(), { type: "broadcast", method: "thread-stream-following-changed",
    params: { following: true }, version: 1, sourceClientId: CLIENT_ID, targetClientIds: [OWNER_ID] });
  f.client.broadcast("thread-stream-following-changed", { following: false }, 1, []);
  f.client.broadcast("fixture-barrier", {}, 0);
  assert.equal((await f.take()).method, "fixture-barrier");
});

test("fragmented headers/payloads including split Unicode and coalesced frames dispatch intact", async (t) => {
  const socket = new Socket();
  const f = await fixture(t, { client: { clientSocket: socket } });
  await f.ready;
  const first = stateEvent({ type: "snapshot", revision: 1, conversationState: { id: "offline-fixture", label: "汉字😀" } });
  const second = stateEvent({ type: "patches", baseRevision: 1, revision: 2,
    patches: [{ op: "replace", path: ["turns", 0, "approvalRequests", 1], value: { id: "审批" } }] });
  const received: Frame[] = [];
  f.client.subscribe((event) => received.push(event));
  const firstFrame = encode(first);
  // Inject deterministically into a real offline clientSocket so OS coalescing cannot hide split boundaries.
  for (const byte of firstFrame) socket.emit("data", Buffer.from([byte]));
  socket.emit("data", Buffer.concat([encode(second), encode(first)]));
  assert.deepEqual(received, [JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first))]);
  assert.deepEqual(((received[1]!.params as Frame).change as Frame).patches,
    [{ op: "replace", path: ["turns", 0, "approvalRequests", 1], value: { id: "审批" } }]);
});

test("subscriptions honor targets and unsubscribe; callback failures are isolated", async (t) => {
  const f = await fixture(t);
  await f.ready;
  const received: Frame[] = [];
  f.client.subscribe(() => { throw new Error("fixture subscriber failure"); });
  const unsubscribe = f.client.subscribe((event) => received.push(event));
  const change = { type: "snapshot", revision: 0, conversationState: {} };
  const seen = new Promise<void>((resolve) => f.client.subscribe(() => resolve()));
  f.peer.write(Buffer.concat([encode(stateEvent(change, [OWNER_ID])), encode(stateEvent(change, [])), encode(stateEvent(change, [CLIENT_ID]))]));
  await seen;
  assert.equal(received.length, 1);
  unsubscribe();
  const barrier = new Promise<void>((resolve) => f.client.subscribe(() => resolve()));
  f.peer.write(encode(stateEvent(change)));
  await barrier;
  assert.equal(received.length, 1);
  assert.equal(f.client.clientId, CLIENT_ID);
});

test("client discovery always declines ownership and incoming requests get the verified no-handler error", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const incoming = { type: "request", requestId: randomUUID(), sourceClientId: OWNER_ID,
    method: "thread-owner-discovery", version: 1, params: { hostId: "local", conversationId: "offline-fixture" } };
  const discovery = { type: "client-discovery-request", requestId: randomUUID(), request: incoming };
  f.peer.write(Buffer.concat([encode(discovery), encode(incoming)]));
  assert.deepEqual(await f.take(), { type: "client-discovery-response", requestId: discovery.requestId, response: { canHandle: false } });
  assert.deepEqual(await f.take(), { type: "response", requestId: incoming.requestId, resultType: "error", error: "no-handler-for-request" });
});

test("unknown/late/duplicate response IDs never settle a different request", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const pending = f.client.request("fixture", {}, { timeoutMs: 80 });
  const frame = await f.take();
  f.peer.write(encode(success({ ...frame, requestId: randomUUID() })));
  await assert.rejects(pending, /timed out/);
  const next = f.client.request("fixture", {});
  const nextFrame = await f.take();
  f.peer.write(Buffer.concat([encode(success(frame)), encode(success(nextFrame, { exact: true })), encode(success(nextFrame))]));
  assert.deepEqual((await next).result, { exact: true });
  assert.equal(f.client.clientId, CLIENT_ID);
});

test("wire error responses reject even without success-only method/result/owner fields", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const pending = f.client.request("thread-owner-discovery", {});
  const frame = await f.take();
  f.peer.write(encode({ type: "response", requestId: frame.requestId, resultType: "error", error: "no-client-found" }));
  await assert.rejects(pending, /no-client-found/);
  assert.equal(f.client.clientId, CLIENT_ID);
});

for (const [label, modify] of [
  ["wrong method", (wire: Frame) => ({ ...wire, method: "different-method" })],
  ["wrong targeted owner", (wire: Frame) => ({ ...wire, handledByClientId: CLIENT_ID })],
  ["missing result", (wire: Frame) => { const { result: _result, ...rest } = wire; return rest; }],
  ["missing owner", (wire: Frame) => { const { handledByClientId: _owner, ...rest } = wire; return rest; }],
  ["invalid result type", (wire: Frame) => ({ ...wire, resultType: "unknown" })],
  ["malformed wire error", (wire: Frame) => ({ ...wire, resultType: "error", error: { message: "bad" } })],
] as const) {
  test(`matching response with ${label} fails closed`, async (t) => {
    const f = await fixture(t);
    await f.ready;
    await f.take();
    const pending = f.client.request("fixture", {}, { targetClientId: OWNER_ID });
    const frame = await f.take();
    f.peer.write(encode(modify(success(frame))));
    await assert.rejects(pending, /invalid|mismatch/);
    assert.equal(f.client.clientId, null);
    await assert.rejects(f.client.connect(), /closed/);
  });
}

for (const length of [0, DESKTOP_IPC_MAX_FRAME_BYTES + 1, 0xffff_ffff]) {
  test(`advertised frame length ${length} is rejected from its header alone`, async (t) => {
    const f = await fixture(t);
    await f.ready;
    await f.take();
    const pending = f.client.request("fixture", {});
    await f.take();
    const header = Buffer.alloc(4);
    header.writeUInt32LE(length);
    f.peer.write(header);
    await assert.rejects(pending, /frame length/);
    assert.equal(f.client.clientId, null);
  });
}

test("outbound frame limit rejects oversize requests and broadcasts without poisoning the connection", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const params = { value: "a".repeat(DESKTOP_IPC_MAX_FRAME_BYTES) };
  await assert.rejects(f.client.request("oversize", params), /8 MiB/);
  assert.throws(() => f.client.broadcast("oversize", params, 0), /8 MiB/);
  const pending = f.client.request("fixture", {});
  const frame = await f.take();
  assert.equal(frame.method, "fixture");
  f.peer.write(encode(success(frame)));
  await pending;
});

test("an exactly 8 MiB UTF-8 JSON payload is accepted", async (t) => {
  const socket = new Socket();
  const f = await fixture(t, { client: { clientSocket: socket } });
  await f.ready;
  const event = stateEvent({ type: "snapshot", revision: 1, conversationState: {}, padding: "" });
  const emptyBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
  (event.params as Frame).change = { ...(event.params as Frame).change as Frame, padding: "a".repeat(DESKTOP_IPC_MAX_FRAME_BYTES - emptyBytes) };
  const frame = encode(event);
  assert.equal(frame.readUInt32LE(0), DESKTOP_IPC_MAX_FRAME_BYTES);
  let received = false;
  f.client.subscribe(() => { received = true; });
  socket.emit("data", frame);
  assert.equal(received, true);
});

test("pending requests are bounded at 32 and timeout frees capacity", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const pending = Array.from({ length: 32 }, () => f.client.request("fixture", {}, { timeoutMs: 80 }));
  const settled = Promise.allSettled(pending);
  await assert.rejects(f.client.request("fixture", {}), /limit \(32\)/);
  const results = await settled;
  assert.equal(results.filter((result) => result.status === "rejected").length, 32);
  f.frames.length = 0;
  const next = f.client.request("after-timeouts", {});
  const frame = await f.take((message) => message.method === "after-timeouts");
  f.peer.write(encode(success(frame)));
  await next;
});

for (const action of ["disconnect", "close"] as const) {
  test(`${action} settles all pending requests, clears identity, and notifies close exactly once`, async (t) => {
    const f = await fixture(t);
    await f.ready;
    await f.take();
    let closeCount = 0;
    let removedCount = 0;
    f.client.onClose(() => { throw new Error("fixture listener failure"); });
    f.client.onClose(() => { closeCount += 1; });
    f.client.onClose(() => { removedCount += 1; })();
    const pending = [f.client.request("one", {}), f.client.request("two", {})];
    const settled = Promise.allSettled(pending);
    await f.take();
    await f.take();
    if (action === "disconnect") f.peer.end();
    else f.client.close();
    assert.equal((await settled).filter((result) => result.status === "rejected").length, 2);
    f.client.close();
    await tick();
    assert.equal(closeCount, 1);
    assert.equal(removedCount, 0);
    assert.equal(f.client.clientId, null);
    await assert.rejects(f.client.request("after-close", {}), /closed/);
  });
}

for (const [label, value] of [
  ["null", null], ["array", []], ["unknown envelope", { type: "other" }],
  ["bad broadcast", { type: "broadcast", method: "x", params: [], version: 1, sourceClientId: OWNER_ID }],
  ["bad discovery", { type: "client-discovery-request", requestId: randomUUID(), request: null }],
  ["bad request", { type: "request", requestId: randomUUID() }],
] as const) {
  test(`malformed ${label} closes the connection and settles pending requests`, async (t) => {
    const f = await fixture(t);
    await f.ready;
    await f.take();
    const pending = f.client.request("fixture", {});
    await f.take();
    f.peer.write(encode(value));
    await assert.rejects(pending, /invalid|unexpected/);
  });
}

test("invalid JSON and invalid UTF-8 fail closed without exposing the offending payload", async (t) => {
  for (const payload of [Buffer.from("not-json-sensitive-fixture"), Buffer.from([0xff])]) {
    const f = await fixture(t);
    await f.ready;
    await f.take();
    const pending = f.client.request("fixture", {});
    await f.take();
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    f.peer.write(Buffer.concat([header, payload]));
    await assert.rejects(pending, (error: Error) => /invalid UTF-8\/JSON/.test(error.message) && !error.message.includes("sensitive"));
  }
});

for (const [label, result, owner] of [
  ["missing ID", {}, CLIENT_ID], ["non-string ID", { clientId: 42 }, CLIENT_ID],
  ["empty ID", { clientId: "" }, CLIENT_ID], ["initializing placeholder", { clientId: "initializing-client" }, "initializing-client"],
  ["mismatched ID", { clientId: OWNER_ID }, CLIENT_ID],
] as const) {
  test(`initialize rejects ${label} and never exposes a usable client identity`, async (t) => {
    const f = await fixture(t, { initialize: (frame, peer) => peer.write(encode(success(frame, result, owner))) });
    await assert.rejects(f.ready, /initialize client identity/);
    assert.equal(f.client.clientId, null);
  });
}

test("initialize wire errors surface; absent handshake times out; close during handshake rejects connect", async (t) => {
  const error = await fixture(t, { initialize: (frame, peer) => peer.write(encode({
    type: "response", requestId: frame.requestId, resultType: "error", error: "fixture-initialize-rejected",
  })) });
  await assert.rejects(error.ready, /fixture-initialize-rejected/);
  const absent = await fixture(t, { initialize: () => {}, client: { connectTimeoutMs: 60 } });
  await assert.rejects(absent.ready, /timed out/);
  const closing = await fixture(t, { initialize: () => {} });
  await closing.take();
  closing.client.close();
  await assert.rejects(closing.ready, /closed/);
});

test("constructor is inert; pre-connect calls and unsafe options are rejected", async () => {
  const client = new DesktopIpcClient();
  assert.equal(client.clientId, null);
  await assert.rejects(client.request("fixture", {}), /not initialized/);
  assert.throws(() => client.broadcast("fixture", {}, 0), /not initialized/);
  client.close();
  await assert.rejects(client.connect(), /closed/);
  for (const requestTimeoutMs of [0, -1, NaN, Infinity, 0.5, 2_147_483_648]) {
    assert.throws(() => new DesktopIpcClient({ requestTimeoutMs }), /positive timer-safe/);
  }
});

test("request serialization failure frees its slot; invalid versions/targets/timeouts do not write", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const cyclic: Frame = {};
  cyclic.self = cyclic;
  await assert.rejects(f.client.request("fixture", cyclic), /JSON serializable/);
  await assert.rejects(f.client.request("initialize", {}), /reserved/);
  await assert.rejects(f.client.request("fixture", {}, { version: -1 }), /invalid/);
  await assert.rejects(f.client.request("fixture", {}, { targetClientId: "" }), /invalid/);
  await assert.rejects(f.client.request("fixture", {}, { timeoutMs: 0 }), /positive/);
  assert.throws(() => f.client.broadcast("fixture", {}, 0, [""]), /targets/);
  const response = f.client.request("fixture", {});
  const frame = await f.take();
  f.peer.write(encode(success(frame)));
  await response;
});

test("injected local Unix socket/Windows fixture pipe connects without any production router startup", async (t) => {
  const f = await fixture(t, { localPipe: true });
  await f.ready;
  assert.equal(f.client.clientId, CLIENT_ID);
  assert.equal(f.connections, 1);
});

test("an unavailable offline endpoint rejects connect without starting a server", async () => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const client = new DesktopIpcClient({ endpoint: { host: "127.0.0.1", port: address.port } });
  try { await assert.rejects(client.connect(), /socket error/); }
  finally { client.close(); }
});

test("default request timeout is exactly 3 seconds and the timed-out slot is retired", async (t) => {
  const f = await fixture(t, { client: { requestTimeoutMs: undefined } });
  await f.ready;
  await f.take();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = f.client.request("fixture", {});
  const rejection = assert.rejects(pending, /timed out/);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  const frame = await f.take();
  assert.equal(frame.timeoutMs, undefined);
  t.mock.timers.tick(2_999);
  await tick();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await rejection;
  assert.equal(settled, true);
});

test("connect waits for a fragmented initialize response before exposing the client ID", async (t) => {
  const socket = new Socket();
  const f = await fixture(t, { client: { clientSocket: socket }, initialize: () => {} });
  const initial = await f.take();
  const frame = encode(success(initial, { clientId: CLIENT_ID }, CLIENT_ID));
  socket.emit("data", frame.subarray(0, 2));
  assert.equal(f.client.clientId, null);
  socket.emit("data", frame.subarray(2, frame.length - 1));
  assert.equal(f.client.clientId, null);
  socket.emit("data", frame.subarray(frame.length - 1));
  await f.ready;
  assert.equal(f.client.clientId, CLIENT_ID);
});

test("an already-connected injected clientSocket performs a single handshake", async (t) => {
  const f = await fixture(t, { connectedSocket: true });
  await f.ready;
  assert.equal((await f.take()).method, "initialize");
  assert.equal(f.client.clientId, CLIENT_ID);
  assert.equal(f.connections, 1);
});

test("backpressure bounds the write queue and rejection does not leave pending request slots", async (t) => {
  const socket = new Socket();
  const f = await fixture(t, { client: { clientSocket: socket } });
  await f.ready;
  await f.take();
  Object.defineProperty(socket, "writableLength", { configurable: true, value: DESKTOP_IPC_MAX_FRAME_BYTES });
  await assert.rejects(f.client.request("fixture", {}), /write queue/);
  assert.throws(() => f.client.broadcast("fixture", {}, 0), /write queue/);
  Reflect.deleteProperty(socket, "writableLength");
  const next = f.client.request("fixture", {});
  const frame = await f.take();
  f.peer.write(encode(success(frame)));
  await next;
});

test("asynchronous socket write errors close transport and settle pending requests", async (t) => {
  const socket = new Socket();
  const f = await fixture(t, { client: { clientSocket: socket } });
  await f.ready;
  const write = socket.write;
  socket.write = ((_frame: Buffer, callback: (error: Error) => void) => {
    queueMicrotask(() => callback(new Error("fixture write error")));
    return false;
  }) as typeof socket.write;
  try {
    await assert.rejects(f.client.request("fixture", {}), /write failed/);
    assert.equal(f.client.clientId, null);
  } finally { socket.write = write; }
});

test("a partial frame followed by disconnect rejects rather than treating partial JSON as a response", async (t) => {
  const f = await fixture(t);
  await f.ready;
  await f.take();
  const pending = f.client.request("fixture", {});
  const frame = await f.take();
  const reply = encode(success(frame));
  f.peer.end(reply.subarray(0, reply.length - 2));
  await assert.rejects(pending, /connection closed/);
});
