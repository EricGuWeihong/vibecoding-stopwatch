import assert from "node:assert/strict";
import test from "node:test";

import { openOptionalBleTransport, PendingBleTransport, startOptionalBleTransport } from "../src/runtime/optional-ble-transport.ts";
import type { TransportAdapter, TransportFrameHandler } from "../src/transport/transport-adapter.ts";

const controllerRegistry = {
  devices: [{ deviceId: "stopwatch-020000000001", enabled: true, canControl: true,
    authKey: new Uint8Array(32).fill(0x5a) }],
} as never;

test("a BLE helper that cannot launch leaves Wi-Fi usable instead of failing the Bridge", async () => {
  const diagnostics: string[] = [];
  const transport = await openOptionalBleTransport({
    executable: "/does/not/matter",
    executableSha256: undefined,
    registry: controllerRegistry,
    // macOS aborts the helper with SIGABRT when TCC attributes it to a
    // responsible process without a Bluetooth usage description.
    open: () => Promise.reject(new Error("BLE helper exited (SIGABRT)")),
    onDiagnostic: (message) => diagnostics.push(message),
  });

  assert.equal(transport, undefined);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /SIGABRT/u);
  assert.match(diagnostics[0]!, /Wi-Fi/u);
});

test("no enabled controller Watch degrades BLE only, not the whole Bridge", async () => {
  const diagnostics: string[] = [];
  let opened = false;
  const transport = await openOptionalBleTransport({
    executable: "/does/not/matter",
    executableSha256: undefined,
    registry: { devices: [{ deviceId: "stopwatch-020000000001", enabled: false, canControl: true }] } as never,
    open: () => { opened = true; return Promise.reject(new Error("unreachable")); },
    onDiagnostic: (message) => diagnostics.push(message),
  });

  assert.equal(transport, undefined);
  assert.equal(opened, false);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /controller/u);
});

test("a healthy helper is still wired up with the contract device name", async () => {
  const diagnostics: string[] = [];
  const sentinel = { marker: "transport" };
  let seenArgs: readonly string[] | null = null;
  const transport = await openOptionalBleTransport({
    executable: "/helper",
    executableSha256: "abc",
    registry: controllerRegistry,
    open: (options) => { seenArgs = options.args; return Promise.resolve(sentinel as never); },
    onDiagnostic: (message) => diagnostics.push(message),
  });

  assert.equal(transport, sentinel);
  // Derived from the controller's pairing key, not from its hardware id.
  assert.deepEqual(seenArgs, ["VibeCoding-DBBFAC"]);
  assert.deepEqual(diagnostics, []);
});

function fakeHelper() {
  const frameHandlers = new Set<TransportFrameHandler>();
  const linkLostHandlers = new Set<() => void>();
  const sent: Uint8Array[] = [];
  const reconnects: string[] = [];
  let closed = 0;
  const transport: TransportAdapter = {
    kind: "ble",
    maxFrameBytes: 180,
    send: async (frame) => { sent.push(frame); },
    onFrame: (handler) => { frameHandlers.add(handler); return () => frameHandlers.delete(handler); },
    onLinkLost: (handler) => { linkLostHandlers.add(handler); return () => linkLostHandlers.delete(handler); },
    requestReconnect: (reason) => { reconnects.push(reason); },
    close: async () => { closed += 1; },
  };
  return {
    transport, sent, reconnects,
    get closed() { return closed; },
    deliver: async (frame: Uint8Array) => { for (const handler of frameHandlers) await handler(frame); },
    loseLink: () => { for (const handler of linkLostHandlers) handler(); },
  };
}

test("the Bridge does not wait for the BLE helper: handlers registered early receive frames once it is ready", async () => {
  const helper = fakeHelper();
  let finishOpening!: (transport: TransportAdapter) => void;
  const pending = new PendingBleTransport(new Promise((resolve) => { finishOpening = resolve; }));
  const received: number[] = [];
  let linkLost = 0;
  pending.onFrame((frame) => { received.push(frame[0]!); });
  pending.onLinkLost(() => { linkLost += 1; });

  assert.equal(pending.kind, "ble");
  assert.equal(pending.ready, false);
  assert.equal(pending.maxFrameBytes, 20);
  await assert.rejects(pending.send(Uint8Array.of(1)), /not ready/u);
  pending.requestReconnect("before ready");

  finishOpening(helper.transport);
  assert.equal(await pending.opened, true);
  assert.equal(pending.ready, true);
  assert.equal(pending.maxFrameBytes, 180);
  await helper.deliver(Uint8Array.of(7));
  assert.deepEqual(received, [7]);
  await pending.send(Uint8Array.of(2), { bestEffort: true });
  assert.deepEqual(helper.sent.map((frame) => frame[0]), [2]);
  helper.loseLink();
  assert.equal(linkLost, 1);
  pending.requestReconnect("stale");
  assert.deepEqual(helper.reconnects, ["stale"]);

  await pending.close();
  assert.equal(helper.closed, 1);
  assert.equal(pending.ready, false);
  await assert.rejects(pending.send(Uint8Array.of(3)), /closed/u);
});

test("a BLE helper that never becomes ready leaves the transport permanently not ready", async () => {
  const pending = new PendingBleTransport(Promise.resolve(undefined));
  assert.equal(await pending.opened, false);
  assert.equal(pending.ready, false);
  await assert.rejects(pending.send(Uint8Array.of(1)), /not ready/u);
  await pending.close();
});

test("closing before the BLE helper is ready closes the helper as soon as it arrives", async () => {
  const helper = fakeHelper();
  let finishOpening!: (transport: TransportAdapter) => void;
  const pending = new PendingBleTransport(new Promise((resolve) => { finishOpening = resolve; }));
  await pending.close();
  finishOpening(helper.transport);
  assert.equal(await pending.opened, false);
  assert.equal(helper.closed, 1);
});

test("starting BLE in the background still reports a missing controller at once without launching", () => {
  const diagnostics: string[] = [];
  let opened = false;
  const transport = startOptionalBleTransport({
    executable: "/does/not/matter",
    executableSha256: undefined,
    registry: { devices: [{ deviceId: "stopwatch-020000000001", enabled: false, canControl: true }] } as never,
    open: () => { opened = true; return Promise.reject(new Error("unreachable")); },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  assert.equal(transport, undefined);
  assert.equal(opened, false);
  assert.match(diagnostics[0]!, /controller/u);
});

test("starting BLE in the background returns before the helper is ready and reports a failed launch", async () => {
  const diagnostics: string[] = [];
  let fail!: (error: Error) => void;
  let attempts = 0;
  const transport = startOptionalBleTransport({
    executable: "/helper",
    executableSha256: undefined,
    registry: controllerRegistry,
    open: () => { attempts += 1; return new Promise((_, reject) => { fail = reject; }); },
    onDiagnostic: (message) => diagnostics.push(message),
    retryDelaysMs: [60_000],
  });
  assert.ok(transport);
  assert.equal(transport.ready, false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  fail(new Error("BLE helper readiness timed out"));
  while (diagnostics.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(diagnostics[0]!, /readiness timed out.*Wi-Fi/u);
  // Closing during the backoff wait cancels the retry instead of leaving it armed.
  await transport.close();
  assert.equal(await transport.opened, false);
  assert.equal(attempts, 1);
});

test("a Watch that appears after the Bridge started is picked up by the background retry", async () => {
  const diagnostics: string[] = [];
  const helper = fakeHelper();
  const opens: (readonly string[])[] = [];
  const transport = startOptionalBleTransport({
    executable: "/helper",
    executableSha256: undefined,
    registry: controllerRegistry,
    // Watch still booting for the first three scans, then found.
    open: (request) => {
      opens.push(request.args);
      return opens.length <= 3
        ? Promise.reject(new Error("BLE helper readiness timed out"))
        : Promise.resolve(helper.transport as never);
    },
    onDiagnostic: (message) => diagnostics.push(message),
    retryDelaysMs: [1, 2, 4],
  });
  assert.ok(transport);
  const received: number[] = [];
  transport.onFrame((frame) => { received.push(frame[0]!); });

  assert.equal(await transport.opened, true);
  assert.equal(transport.ready, true);
  assert.equal(opens.length, 4);
  assert.deepEqual(opens.at(-1), ["VibeCoding-DBBFAC"], "retries use the same pairing-derived device name");
  await helper.deliver(Uint8Array.of(9));
  assert.deepEqual(received, [9], "a late helper is wired exactly like a first-time success");
  await transport.send(Uint8Array.of(4));
  assert.deepEqual(helper.sent.map((frame) => frame[0]), [4]);
  assert.equal(diagnostics.length, 4, "one line per failure, one for the late success");
  assert.match(diagnostics[0]!, /unavailable: BLE helper readiness timed out\. Wi-Fi is unaffected/u);
  assert.match(diagnostics[1]!, /retry 1 failed/u);
  assert.match(diagnostics[3]!, /ready after 4 attempts/u);
  await transport.close();
  assert.equal(helper.closed, 1);
});

test("BLE retry backs off to its ceiling, logs sparsely there and stops when closed", async () => {
  const diagnostics: string[] = [];
  const delays: number[] = [];
  let attempts = 0;
  let lastAt = performance.now();
  const pending = new PendingBleTransport(Promise.reject(new Error("first scan missed the Watch")), {
    reopen: () => {
      attempts += 1;
      const now = performance.now();
      delays.push(now - lastAt);
      lastAt = now;
      if (attempts === 2) throw new Error("synchronous failure still retries");
      return Promise.reject(new Error("still no Watch"));
    },
    delaysMs: [1, 2, 3],
    onDiagnostic: (message) => diagnostics.push(message),
  });
  while (attempts < 25) await new Promise<void>((resolve) => setTimeout(resolve, 2));
  await pending.close();
  const stoppedAt = attempts;
  assert.equal(await pending.opened, false);
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  assert.equal(attempts, stoppedAt, "closing cancels the pending retry");
  assert.equal(pending.ready, false);
  // 1 initial + `stoppedAt` retries; lines for failures 1..3 (backoff) and every 10th at the ceiling.
  const failures = stoppedAt + 1;
  const expectedLines = 3 + Math.floor((failures - 3) / 10);
  assert.equal(diagnostics.length, expectedLines);
  assert.match(diagnostics[0]!, /first scan missed the Watch/u);
  assert.ok(delays.slice(3).every((delay) => delay >= 2), "waits stay at the ceiling");
});

test("a BLE helper that arrives after close during a retry is closed, not attached", async () => {
  const helper = fakeHelper();
  let finish!: (transport: TransportAdapter) => void;
  let reopened = false;
  const pending = new PendingBleTransport(Promise.resolve(undefined), {
    reopen: () => { reopened = true; return new Promise((resolve) => { finish = resolve; }); },
    delaysMs: [1],
    onDiagnostic: () => undefined,
  });
  while (!reopened) await new Promise<void>((resolve) => setTimeout(resolve, 1));
  await pending.close();
  finish(helper.transport);
  assert.equal(await pending.opened, false);
  assert.equal(helper.closed, 1);
  assert.equal(pending.ready, false);
});
