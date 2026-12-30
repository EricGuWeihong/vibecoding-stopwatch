import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { spawn } from "node:child_process";

import { NativeBleTransportAdapter, parseNativeBleHelperEvent } from "../src/transport/native-ble-adapter.ts";


// Generous deadlines: spawning another Node process can take seconds on a loaded
// machine. Polling stops once settled either way, so a slow restart fails the
// test instead of leaving a timer loop that keeps the test process alive.
const DEADLINE_MS = 15_000;

function until(condition: () => boolean, message: string): Promise<void> {
  return new Promise<void>((resolveDone, reject) => {
    let settled = false;
    const deadline = setTimeout(() => { settled = true; reject(new Error(message)); }, DEADLINE_MS);
    const poll = () => {
      if (settled) return;
      if (condition()) { settled = true; clearTimeout(deadline); resolveDone(); } else setTimeout(poll, 10);
    };
    poll();
  });
}

function untilSent(transport: NativeBleTransportAdapter, byte: number, message: string): Promise<void> {
  return new Promise<void>((resolveDone, reject) => {
    let settled = false;
    const deadline = setTimeout(() => { settled = true; reject(new Error(message)); }, DEADLINE_MS);
    const poll = () => {
      if (settled) return;
      void transport.send(Uint8Array.of(byte)).then(() => {
        if (settled) return;
        settled = true; clearTimeout(deadline); resolveDone();
      }).catch(() => { if (!settled) setTimeout(poll, 20); });
    };
    setTimeout(poll, 20);
  });
}

test("native BLE helper protocol is strict and transports binary frames", async (context) => {
  assert.deepEqual(parseNativeBleHelperEvent('{"event":"ready","maxFrameBytes":48}'),
    { event: "ready", maxFrameBytes: 48 });
  assert.throws(() => parseNativeBleHelperEvent('{"event":"ready","maxFrameBytes":900}'), /limit/);
  assert.throws(() => parseNativeBleHelperEvent('{"event":"frame","data":"***"}'), /frame/);
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000,
    writeTimeoutMs: 2_000,
  });
  context.after(() => transport.close());
  assert.equal(transport.maxFrameBytes, 48);
  const received = new Promise<Uint8Array>((resolveFrame) => transport.onFrame(resolveFrame));
  await transport.send(Uint8Array.from([1, 2, 3, 4]));
  assert.deepEqual([...await received], [1, 2, 3, 4]);
  await transport.close();
  await assert.rejects(() => transport.send(Uint8Array.of(1)), /closed/);
});

test("native BLE adapter restarts a failed helper without losing frame handlers", async (context) => {
  let launches = 0;
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000, writeTimeoutMs: 2_000, restartDelayMs: 20,
    spawnProcess: (executable, args) => {
      launches += 1;
      return spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, VIBECODING_TEST_EXIT_AFTER_WRITE: launches === 1 ? "true" : "false" } });
    },
  });
  context.after(() => transport.close());
  const frames: number[][] = [];
  transport.onFrame((frame) => frames.push([...frame]));
  await transport.send(Uint8Array.of(1));
  await untilSent(transport, 2, "helper did not restart");
  assert.equal(launches, 2);
  await until(() => frames.length === 2, "restarted helper frame was not delivered");
  assert.deepEqual(frames, [[1], [2]]);
});

test("native BLE adapter can recycle a nominally connected helper on demand", async (context) => {
  let launches = 0;
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000, writeTimeoutMs: 2_000, restartDelayMs: 20,
    spawnProcess: (executable, args) => {
      launches += 1;
      return spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    },
  });
  context.after(() => transport.close());
  const frames: number[][] = [];
  transport.onFrame((frame) => frames.push([...frame]));
  let linkLost = 0;
  transport.onLinkLost(() => { linkLost += 1; });

  transport.requestReconnect("voice first-chunk timeout");
  assert.equal(linkLost, 1, "the doorbell state of the old link is reported lost");
  await untilSent(transport, 7, "requested helper recycle did not complete");

  assert.equal(launches, 2);
  await until(() => frames.length === 1, "recycled helper frame was not delivered");
  assert.deepEqual(frames, [[7]]);
  assert.equal(linkLost, 1, "a successful restart is not another loss");
});

test("native BLE adapter recycles a helper immediately after a GATT write failure", async (context) => {
  let launches = 0;
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000, writeTimeoutMs: 2_000, restartDelayMs: 20,
    spawnProcess: (executable, args) => {
      launches += 1;
      return spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, VIBECODING_TEST_GATT_FAIL_WRITE: launches === 1 ? "true" : "false" } });
    },
  });
  context.after(() => transport.close());

  await assert.rejects(() => transport.send(Uint8Array.of(1)), /gatt-ProtocolError/u);
  await untilSent(transport, 2, "GATT-failed helper did not restart");
  assert.equal(launches, 2);
});

test("a best-effort write (the doorbell) that fails with a GATT error does not recycle the helper", async (context) => {
  let launches = 0;
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000, writeTimeoutMs: 2_000, restartDelayMs: 20,
    spawnProcess: (executable, args) => {
      launches += 1;
      return spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, VIBECODING_TEST_GATT_FAIL_WRITE: "true" } });
    },
  });
  context.after(() => transport.close());
  await assert.rejects(() => transport.send(Uint8Array.of(1), { bestEffort: true }), /gatt-ProtocolError/u);
  await assert.rejects(() => transport.send(Uint8Array.of(2), { bestEffort: true }), /gatt-ProtocolError/u,
    "the same helper answered again");
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  assert.equal(launches, 1);
});

test("native BLE adapter terminates a helper that never becomes ready", async () => {
  let child: ReturnType<typeof spawn> | null = null;
  await assert.rejects(() => NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    readyTimeoutMs: 30,
    restartDelayMs: 20,
    spawnProcess: (executable, args) => {
      child = spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"] });
      return child;
    },
  }), /readiness timed out/);
  assert.ok(child);
  await new Promise<void>((resolveExit, reject) => {
    if (child!.exitCode !== null || child!.signalCode !== null) { resolveExit(); return; }
    const deadline = setTimeout(() => reject(new Error("unready helper was not terminated")), 1_000);
    child!.once("exit", () => { clearTimeout(deadline); resolveExit(); });
  });
});

test("native BLE adapter waits for delayed readiness and accepts identical duplicate readiness", async (context) => {
  const delayed = NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: ["-e", "setTimeout(() => console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 48 })), 80); setInterval(() => {}, 1000)"],
    readyTimeoutMs: 15_000,
  });
  let settled = false;
  void delayed.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, "open must wait for a usable helper readiness event");
  const delayedTransport = await delayed;
  context.after(() => delayedTransport.close());

  const duplicateTransport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: ["-e", "console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 48 })); setTimeout(() => console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 48 })), 20); process.stdin.setEncoding('utf8'); let input=''; process.stdin.on('data', chunk => { input += chunk; for (;;) { const newline=input.indexOf('\\n'); if (newline < 0) break; const line=input.slice(0,newline); input=input.slice(newline+1); if (!line) continue; const command=JSON.parse(line); if (command.command === 'write') console.log(JSON.stringify({ event: 'write', id: command.id, ok: true })); } }); setInterval(() => {}, 1000)"],
    readyTimeoutMs: 15_000,
    restartDelayMs: 1_000,
  });
  context.after(() => duplicateTransport.close());
  await new Promise((resolve) => setTimeout(resolve, 60));
  await duplicateTransport.send(Uint8Array.of(1));
});

test("native BLE adapter rejects conflicting duplicate readiness", async (context) => {
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: ["-e", "console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 48 })); setTimeout(() => console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 64 })), 20); setInterval(() => {}, 1000)"],
    readyTimeoutMs: 15_000,
    restartDelayMs: 1_000,
  });
  context.after(() => transport.close());
  await new Promise((resolve) => setTimeout(resolve, 60));
  await assert.rejects(() => transport.send(Uint8Array.of(1)), /conflicting readiness/);
});

test("native BLE adapter accepts a negotiated readiness upgrade from the minimum frame size", async (context) => {
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: ["-e", "console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 20 })); setTimeout(() => console.log(JSON.stringify({ event: 'ready', maxFrameBytes: 253 })), 20); process.stdin.setEncoding('utf8'); let input=''; process.stdin.on('data', chunk => { input += chunk; for (;;) { const newline=input.indexOf('\\n'); if (newline < 0) break; const line=input.slice(0,newline); input=input.slice(newline+1); if (!line) continue; const command=JSON.parse(line); if (command.command === 'write') console.log(JSON.stringify({ event: 'write', id: command.id, ok: true })); } }); setInterval(() => {}, 1000)"],
    readyTimeoutMs: 15_000,
    restartDelayMs: 1_000,
  });
  context.after(() => transport.close());
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(transport.maxFrameBytes, 253);
  await transport.send(Uint8Array.of(1));
});

test("native BLE adapter recycles a helper that delivers no frame for the idle window", async (context) => {
  let launches = 0;
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000, writeTimeoutMs: 2_000, restartDelayMs: 20, idleRecycleMs: 1_500,
    spawnProcess: (executable, args) => {
      launches += 1;
      return spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    },
  });
  context.after(() => transport.close());
  await new Promise<void>((resolveRecycled, reject) => {
    const deadline = setTimeout(() => reject(new Error("idle helper was not recycled")), 15_000);
    const poll = () => { if (launches >= 2) { clearTimeout(deadline); resolveRecycled(); } else setTimeout(poll, 20); };
    poll();
  });
  // The recycled helper still carries frames.
  const received = new Promise<Uint8Array>((resolveFrame) => transport.onFrame(resolveFrame));
  await new Promise<void>((resolveReady, reject) => {
    const deadline = setTimeout(() => reject(new Error("recycled helper never became writable")), 15_000);
    const poll = () => {
      void transport.send(Uint8Array.of(9)).then(() => { clearTimeout(deadline); resolveReady(); })
        .catch(() => setTimeout(poll, 20));
    };
    poll();
  });
  assert.deepEqual([...await received], [9]);
});

test("native BLE adapter keeps a helper that keeps delivering frames", async (context) => {
  let launches = 0;
  const transport = await NativeBleTransportAdapter.open({
    executable: process.execPath,
    args: [resolve("bridge/test/fixtures/fake-ble-helper.mjs")],
    readyTimeoutMs: 15_000, writeTimeoutMs: 2_000, restartDelayMs: 20, idleRecycleMs: 600,
    spawnProcess: (executable, args) => {
      launches += 1;
      return spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    },
  });
  context.after(() => transport.close());
  transport.onFrame(() => undefined);
  const until = Date.now() + 1_500;
  while (Date.now() < until) {
    await transport.send(Uint8Array.of(1));
    await new Promise((resolveTick) => setTimeout(resolveTick, 100));
  }
  assert.equal(launches, 1);
});
