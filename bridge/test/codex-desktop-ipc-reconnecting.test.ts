import assert from "node:assert/strict";
import test from "node:test";

import {
  DESKTOP_IPC_CONNECT_ATTEMPT_TIMEOUT_MS, DESKTOP_IPC_RECONNECT_DELAY_MS,
  DesktopIpcReconnectingClient, ReconnectingDesktopIpcClient,
  type DesktopIpcReconnectConnection, type DesktopIpcReconnectScheduler,
} from "../src/providers/codex/desktop-ipc-reconnecting.ts";
import type { DesktopIpcRequestOptions } from "../src/providers/codex/desktop-ipc-client.ts";

type Frame = Record<string, unknown>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush(): Promise<void> { for (let i = 0; i < 8; i += 1) await Promise.resolve(); }

class FakeClock {
  now = 0;
  readonly jobs = new Set<{ at: number; callback: () => void }>();
  readonly schedule: DesktopIpcReconnectScheduler = (callback, delay) => {
    const job = { at: this.now + delay, callback };
    this.jobs.add(job);
    return () => { this.jobs.delete(job); };
  };
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.jobs].filter((job) => job.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.jobs.delete(next);
      this.now = next.at;
      next.callback();
      await flush();
    }
    this.now = end;
    await flush();
  }
}

class FakeClient implements DesktopIpcReconnectConnection {
  clientId: string | null = null;
  connectCalls = 0;
  closeCalls = 0;
  readonly connection = deferred<void>();
  readonly events = new Set<(event: Frame) => void>();
  readonly closeEvents = new Set<() => void>();
  readonly requests: { method: string; params: Frame; options?: DesktopIpcRequestOptions; response: ReturnType<typeof deferred<Frame>> }[] = [];
  readonly broadcasts: { method: string; params: Frame; version: number; targets?: readonly string[] }[] = [];
  broadcastResult: Promise<void> | undefined;
  connect(): Promise<void> { this.connectCalls += 1; return this.connection.promise; }
  request(method: string, params: Frame, options?: DesktopIpcRequestOptions): Promise<Frame> {
    const response = deferred<Frame>();
    this.requests.push({ method, params, options, response });
    return response.promise;
  }
  broadcast(method: string, params: Frame, version: number, targets?: readonly string[]): void | Promise<void> {
    this.broadcasts.push({ method, params, version, targets });
    return this.broadcastResult;
  }
  subscribe(handler: (event: Frame) => void): () => void {
    this.events.add(handler); return () => { this.events.delete(handler); };
  }
  onClose(handler: () => void): () => void {
    this.closeEvents.add(handler); return () => { this.closeEvents.delete(handler); };
  }
  close(): void {
    this.closeCalls += 1;
    this.clientId = null;
    for (const handler of [...this.closeEvents]) handler();
  }
  succeed(id = "offline-client"): void { this.clientId = id; this.connection.resolve(); }
  fail(): void { this.connection.reject(new Error("offline unavailable")); }
  disconnect(): void {
    this.clientId = null;
    for (const handler of [...this.closeEvents]) handler();
  }
  emit(event: Frame): void { for (const handler of [...this.events]) handler(event); }
}

function fixture() {
  const clock = new FakeClock();
  const clients: FakeClient[] = [];
  const facade = new ReconnectingDesktopIpcClient({
    schedule: clock.schedule, createClient: () => { const client = new FakeClient(); clients.push(client); return client; },
  });
  return { clock, clients, facade };
}

test("constructor is inert and disconnected RPC calls reject without starting a connection", async () => {
  const { facade, clients, clock } = fixture();
  assert.equal(DesktopIpcReconnectingClient, ReconnectingDesktopIpcClient);
  assert.equal(DESKTOP_IPC_RECONNECT_DELAY_MS, 3_000);
  assert.equal(DESKTOP_IPC_CONNECT_ATTEMPT_TIMEOUT_MS, 3_000);
  assert.equal(facade.ready, false);
  assert.equal(facade.clientId, null);
  await assert.rejects(facade.request("approval", {}), /not ready/);
  await assert.rejects(facade.broadcast("following", {}, 1), /not ready/);
  await clock.advance(9_000);
  assert.equal(clients.length, 0);
  assert.equal(clock.jobs.size, 0);
  facade.close();
});

test("cold startup failure retries a NEW client at exactly 3 seconds and does not bypass backoff", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  const failure = assert.rejects(initial, /offline unavailable/);
  clients[0]!.fail();
  await failure;
  assert.equal(clients[0]!.closeCalls, 1);
  assert.equal(clock.jobs.size, 1);
  for (let i = 0; i < 4; i += 1) await assert.rejects(facade.connect(), /backoff/);
  await clock.advance(2_999);
  assert.equal(clients.length, 1);
  await clock.advance(1);
  assert.equal(clients.length, 2);
  assert.notEqual(clients[0], clients[1]);
  assert.equal(clients[1]!.connectCalls, 1);
  clients[1]!.succeed("second-client");
  await flush();
  assert.equal(facade.ready, true);
  assert.equal(facade.clientId, "second-client");
  assert.equal(clock.jobs.size, 0);
  assert.equal(clients.flatMap((client) => client.requests).length, 0);
  assert.equal(clients.flatMap((client) => client.broadcasts).length, 0);
  facade.close();
});

test("concurrent connect calls share one attempt; a hung attempt is bounded and late success ignored", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  assert.equal(facade.connect(), initial);
  assert.equal(facade.connect(), initial);
  const failure = assert.rejects(initial, /timed out/);
  await clock.advance(3_000);
  await failure;
  assert.equal(clients.length, 1);
  assert.equal(clients[0]!.closeCalls, 1);
  clients[0]!.succeed("late-old-client");
  await flush();
  assert.equal(facade.ready, false);
  await clock.advance(2_999);
  assert.equal(clients.length, 1);
  await clock.advance(1);
  assert.equal(clients.length, 2);
  assert.equal(facade.connect(), facade.connect());
  clients[1]!.succeed("fresh-client");
  await flush();
  assert.equal(facade.clientId, "fresh-client");
  facade.close();
});

test("disconnect preserves event/close subscriptions across multiple recoveries and rejects notready RPC", async () => {
  const { facade, clients, clock } = fixture();
  const received: Frame[] = [];
  let losses = 0;
  facade.subscribe((event) => received.push(event));
  facade.onClose(() => { losses += 1; });
  const initial = facade.connect();
  clients[0]!.succeed();
  await initial;
  for (let i = 0; i < 2; i += 1) {
    const old = clients[i]!;
    old.emit({ generation: i });
    old.disconnect();
    assert.equal(facade.ready, false);
    assert.equal(losses, i + 1);
    await assert.rejects(facade.request("approval", {}), /not ready/);
    await assert.rejects(facade.broadcast("following", {}, 1), /not ready/);
    assert.equal(old.requests.length, 0);
    assert.equal(old.broadcasts.length, 0);
    assert.equal(old.events.size, 0);
    assert.equal(old.closeEvents.size, 0);
    await clock.advance(3_000);
    clients[i + 1]!.succeed(`client-${i + 1}`);
    await flush();
  }
  clients[2]!.emit({ generation: 2 });
  assert.deepEqual(received, [{ generation: 0 }, { generation: 1 }, { generation: 2 }]);
  facade.close();
});

test("disconnect cancels caller pending approval immediately, never replays it, and fences late results/events", async () => {
  const { facade, clients, clock } = fixture();
  const connected = facade.connect();
  const first = clients[0]!;
  first.succeed();
  await connected;
  const events: Frame[] = [];
  facade.subscribe((event) => events.push(event));
  const staleEvent = [...first.events][0]!;
  const staleClose = [...first.closeEvents][0]!;
  const params = { requestId: "approval-1", decision: "accept" };
  const options = { targetClientId: "owner", version: 1 };
  const approval = facade.request("thread-follower-command-approval-decision", params, options);
  const failed = assert.rejects(approval, /connection closed/);
  assert.equal(first.requests[0]!.params, params);
  assert.equal(first.requests[0]!.options, options);
  first.disconnect();
  await failed;
  await clock.advance(3_000);
  const second = clients[1]!;
  second.succeed();
  await flush();
  first.requests[0]!.response.resolve({ old: true });
  staleEvent({ stale: true });
  staleClose();
  await flush();
  assert.equal(second.requests.length, 0);
  assert.equal(second.broadcasts.length, 0);
  assert.equal(facade.ready, true);
  assert.deepEqual(events, []);
  const discovery = facade.request("thread-owner-discovery", { conversationId: "fixture" }, { version: 1 });
  const wire = { type: "response", resultType: "success", handledByClientId: "owner", result: {} };
  second.requests[0]!.response.resolve(wire);
  assert.equal(await discovery, wire);
  facade.close();
});

test("broadcast forwards exactly once and async failures do not cause automatic RPC retries", async () => {
  const { facade, clients, clock } = fixture();
  const connected = facade.connect();
  clients[0]!.succeed();
  await connected;
  const params = { following: true };
  const targets = ["owner"];
  await facade.broadcast("thread-stream-following-changed", params, 1, targets);
  assert.deepEqual(clients[0]!.broadcasts, [{ method: "thread-stream-following-changed", params, version: 1, targets }]);
  const asyncWrite = deferred<void>();
  clients[0]!.broadcastResult = asyncWrite.promise;
  const sent = facade.broadcast("fixture-broadcast", {}, 7);
  const rejection = assert.rejects(sent, /fixture write rejected/);
  asyncWrite.reject(new Error("fixture write rejected"));
  await rejection;
  const rpc = facade.request("fixture-request", {});
  const rpcFailure = assert.rejects(rpc, /wire error/);
  clients[0]!.requests[0]!.response.reject(new Error("wire error"));
  await rpcFailure;
  await clock.advance(9_000);
  assert.equal(clients.length, 1);
  assert.equal(clients[0]!.broadcasts.length, 2);
  assert.equal(clients[0]!.requests.length, 1);
  facade.close();
});

test("close stops backoff, is idempotent, and future calls never create clients", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  const failed = assert.rejects(initial);
  clients[0]!.fail();
  await failed;
  facade.close();
  facade.close();
  assert.equal(clock.jobs.size, 0);
  await clock.advance(30_000);
  assert.equal(clients.length, 1);
  await assert.rejects(facade.connect(), /closed/);
  await assert.rejects(facade.request("fixture", {}), /closed/);
  await assert.rejects(facade.broadcast("fixture", {}, 0), /closed/);
});

test("close during handshake cancels its deadline and ignores subsequently resolved initialize", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  const failed = assert.rejects(initial, /closed/);
  facade.close();
  await failed;
  clients[0]!.succeed();
  await clock.advance(30_000);
  assert.equal(facade.ready, false);
  assert.equal(facade.clientId, null);
  assert.equal(clients.length, 1);
  assert.equal(clients[0]!.closeCalls, 1);
  assert.equal(clock.jobs.size, 0);
});

test("permanent subscription unsubscribe and failing callbacks do not affect other listeners or retries", async () => {
  const { facade, clients, clock } = fixture();
  let kept = 0, removed = 0, closeKept = 0, closeRemoved = 0;
  facade.subscribe(() => { throw new Error("fixture listener failure"); });
  facade.subscribe(() => { kept += 1; });
  facade.subscribe(() => { removed += 1; })();
  facade.onClose(() => { throw new Error("fixture close failure"); });
  facade.onClose(() => { closeKept += 1; });
  facade.onClose(() => { closeRemoved += 1; })();
  const initial = facade.connect();
  clients[0]!.succeed();
  await initial;
  clients[0]!.emit({});
  clients[0]!.disconnect();
  await clock.advance(3_000);
  clients[1]!.succeed();
  await flush();
  clients[1]!.emit({});
  assert.equal(kept, 2);
  assert.equal(closeKept, 1);
  assert.equal(removed, 0);
  assert.equal(closeRemoved, 0);
  facade.close();
});

test("synchronous factory/connect failures also obey one bounded retry schedule", async () => {
  const clock = new FakeClock();
  let calls = 0;
  const next = new FakeClient();
  const facade = new ReconnectingDesktopIpcClient({ schedule: clock.schedule, createClient: () => {
    calls += 1;
    if (calls === 1) throw new Error("fixture factory failure");
    if (calls === 2) {
      const client = new FakeClient();
      client.connect = () => { throw new Error("fixture sync connect failure"); };
      return client;
    }
    return next;
  } });
  await assert.rejects(facade.connect(), /factory failure/);
  await clock.advance(3_000);
  assert.equal(calls, 2);
  assert.equal(clock.jobs.size, 1);
  await clock.advance(3_000);
  next.succeed();
  await flush();
  assert.equal(calls, 3);
  assert.equal(facade.ready, true);
  facade.close();
});

test("close notification reentrant connect cannot duplicate an attempt or bypass retry", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  clients[0]!.succeed();
  await initial;
  let polled: Promise<void> | undefined;
  facade.onClose(() => { polled = facade.connect(); void polled.catch(() => {}); });
  clients[0]!.disconnect();
  await assert.rejects(polled!, /backoff/);
  await clock.advance(3_000);
  assert.equal(clients.length, 2);
  assert.equal(clients[1]!.connectCalls, 1);
  facade.close();
});

test("disconnect rejects an in-flight async broadcast without replaying following after recovery", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  clients[0]!.succeed();
  await initial;
  const write = deferred<void>();
  clients[0]!.broadcastResult = write.promise;
  const following = facade.broadcast("thread-stream-following-changed", { following: true }, 1);
  const failed = assert.rejects(following, /connection closed/);
  clients[0]!.disconnect();
  await failed;
  await clock.advance(3_000);
  clients[1]!.succeed();
  await flush();
  write.resolve();
  await flush();
  assert.equal(clients[0]!.broadcasts.length, 1);
  assert.equal(clients[1]!.broadcasts.length, 0);
  facade.close();
});

test("connect resolving without an initialized client ID stays unavailable and retries", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  const failure = assert.rejects(initial, /identity/);
  clients[0]!.connection.resolve();
  await failure;
  assert.equal(facade.ready, false);
  await clock.advance(3_000);
  assert.equal(clients.length, 2);
  facade.close();
});

test("overlapping connect rejection and disconnect callbacks schedule one retry and notify once", async () => {
  const { facade, clients, clock } = fixture();
  let losses = 0;
  facade.onClose(() => { losses += 1; });
  const initial = facade.connect();
  const failure = assert.rejects(initial);
  clients[0]!.fail();
  clients[0]!.disconnect();
  await failure;
  await flush();
  assert.equal(losses, 1);
  assert.equal(clients[0]!.closeCalls, 1);
  assert.equal(clock.jobs.size, 1);
  await clock.advance(3_000);
  assert.equal(clients.length, 2);
  assert.equal(clients[1]!.connectCalls, 1);
  facade.close();
});

test("explicit close immediately rejects in-flight RPC, removes child subscriptions, and leaves no timer", async () => {
  const { facade, clients, clock } = fixture();
  const initial = facade.connect();
  clients[0]!.succeed();
  await initial;
  const pending = facade.request("thread-follower-file-approval-decision", { decision: "accept" });
  const failure = assert.rejects(pending, /closed/);
  facade.close();
  await failure;
  assert.equal(clients[0]!.events.size, 0);
  assert.equal(clients[0]!.closeEvents.size, 0);
  assert.equal(clock.jobs.size, 0);
  await clock.advance(30_000);
  assert.equal(clients.length, 1);
});
