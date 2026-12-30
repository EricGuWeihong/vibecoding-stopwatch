import assert from "node:assert/strict";
import test from "node:test";

import {
  WindowsUsbPairingTransport,
  type WindowsSerialPort,
  type WindowsSerialPortOptions,
} from "../src/pairing/windows-usb-transport.ts";
import { openUsbPairingTransport } from "../src/pairing/open-usb-pairing-transport.ts";
import { PairingUsbFrameDecoder, encodePairingUsbFrame } from "../src/pairing/usb-frame.ts";
import type { PairingRequestTransport } from "../src/pairing/usb-transport.ts";

type Listener = (...arguments_: unknown[]) => void;

class FakeSerialPort implements WindowsSerialPort {
  readonly controls: { dtr?: boolean; rts?: boolean }[] = [];
  readonly writes: Buffer[] = [];
  closed = false;
  onOpen: ((callback: (error?: Error | null) => void) => void) | undefined;
  onControl: ((callback: (error?: Error | null) => void) => void) | undefined;
  onWrite: ((callback: (error?: Error | null) => void) => void) | undefined;
  onDrain: ((callback: (error?: Error | null) => void) => void) | undefined;
  #listeners = new Map<string, Set<Listener>>();

  on(event: "data" | "error" | "close", listener: Listener): this {
    const listeners = this.#listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
    return this;
  }

  open(callback: (error?: Error | null) => void): void {
    if (this.onOpen) {
      this.onOpen(callback);
      return;
    }
    queueMicrotask(() => callback(null));
  }

  set(options: { dtr?: boolean; rts?: boolean }, callback: (error?: Error | null) => void): void {
    this.controls.push(options);
    if (this.onControl) {
      this.onControl(callback);
      return;
    }
    queueMicrotask(() => callback(null));
  }

  write(data: Uint8Array, callback: (error?: Error | null) => void): void {
    this.writes.push(Buffer.from(data));
    if (this.onWrite) {
      this.onWrite(callback);
      return;
    }
    queueMicrotask(() => callback(null));
  }

  drain(callback: (error?: Error | null) => void): void {
    if (this.onDrain) {
      this.onDrain(callback);
      return;
    }
    queueMicrotask(() => callback(null));
  }

  close(callback: (error?: Error | null) => void): void {
    this.closed = true;
    queueMicrotask(() => callback(null));
  }

  emit(event: "data" | "error" | "close", value?: Buffer | Error): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(value);
  }
}

function testOptions(factory: (settings: WindowsSerialPortOptions) => WindowsSerialPort) {
  return { serialFactory: factory, openTimeoutMs: 25, controlTimeoutMs: 25, writeTimeoutMs: 25, drainTimeoutMs: 25 };
}

test("Windows USB transport opens 8N1 without flow control and deasserts RTS/DTR", async () => {
  let settings: WindowsSerialPortOptions | undefined;
  const serial = new FakeSerialPort();
  const transport = await WindowsUsbPairingTransport.open("COM11", testOptions((value) => {
    settings = value;
    return serial;
  }));

  assert.deepEqual(settings, {
    path: "COM11",
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    autoOpen: false,
    rtscts: false,
    xon: false,
    xoff: false,
    xany: false,
  });
  assert.deepEqual(serial.controls, [{ dtr: false, rts: false }]);
  await transport.close();
});

test("darwin and linux selectors do not load or invoke the Windows serialport transport", async () => {
  const nodeTransport: PairingRequestTransport = {
    async request(): Promise<Buffer> { return Buffer.alloc(0); },
    async close(): Promise<void> {},
  };
  const opened: string[] = [];
  const neverLoadWindows = async () => {
    throw new Error("Windows serialport transport was loaded");
  };
  for (const [platform, path] of [["darwin", "/dev/cu.usbmodem101"], ["linux", "/dev/ttyACM0"]] as const) {
    const selected = await openUsbPairingTransport(path, platform, {
      openNodeTransport: async (nodePath) => {
        opened.push(nodePath);
        return nodeTransport;
      },
      loadWindowsTransport: neverLoadWindows,
    });
    assert.equal(selected, nodeTransport);
  }
  assert.deepEqual(opened, ["/dev/cu.usbmodem101", "/dev/ttyACM0"]);
});

test("Windows USB open timeout closes the serial port", async () => {
  const serial = new FakeSerialPort();
  serial.onOpen = () => undefined;
  await assert.rejects(
    () => WindowsUsbPairingTransport.open("COM11", testOptions(() => serial)),
    /open timed out/,
  );
  assert.equal(serial.closed, true);
});

test("Windows USB control-line timeout closes the serial port", async () => {
  const serial = new FakeSerialPort();
  serial.onControl = () => undefined;
  await assert.rejects(
    () => WindowsUsbPairingTransport.open("COM11", testOptions(() => serial)),
    /control timed out/,
  );
  assert.equal(serial.closed, true);
});

test("Windows USB transport matches one frame response and rejects overlapping requests", async () => {
  const serial = new FakeSerialPort();
  const transport = await WindowsUsbPairingTransport.open("COM11", testOptions(() => serial));
  const first = transport.request("proto-ver", Buffer.alloc(0), 100);
  await assert.rejects(() => transport.request("vibe-config", Buffer.alloc(0), 100), /sequential/);

  const decoder = new PairingUsbFrameDecoder();
  const [request] = decoder.push(serial.writes[0]);
  serial.emit("data", encodePairingUsbFrame({
    kind: 2,
    sessionId: request.sessionId,
    requestId: request.requestId,
    status: 0,
    endpoint: "proto-ver",
    payload: Buffer.from("ok"),
  }));
  assert.equal((await first).toString("utf8"), "ok");
  await transport.close();
});

test("Windows USB transport closes safely after a bounded write timeout", async () => {
  const serial = new FakeSerialPort();
  serial.onWrite = () => undefined;
  const transport = await WindowsUsbPairingTransport.open("COM11", testOptions(() => serial));

  await assert.rejects(() => transport.request("proto-ver", Buffer.alloc(0), 100), /write timed out/);
  assert.equal(serial.closed, true);
});

test("Windows USB drain timeout closes the port and clears the pending request", async () => {
  const serial = new FakeSerialPort();
  serial.onDrain = () => undefined;
  const transport = await WindowsUsbPairingTransport.open("COM11", testOptions(() => serial));

  await assert.rejects(() => transport.request("proto-ver", Buffer.alloc(0), 100), /drain timed out/);
  assert.equal(serial.closed, true);
  await assert.rejects(() => transport.request("proto-ver", Buffer.alloc(0), 100), /closed/);
});

test("Windows USB response timeout closes the port and clears the pending request", async () => {
  const serial = new FakeSerialPort();
  const transport = await WindowsUsbPairingTransport.open("COM11", testOptions(() => serial));

  await assert.rejects(() => transport.request("proto-ver", Buffer.alloc(0), 100), /response timed out/);
  assert.equal(serial.closed, true);
  await assert.rejects(() => transport.request("proto-ver", Buffer.alloc(0), 100), /closed/);
});

test("Windows USB transport fails a pending request when the serial port errors", async () => {
  const serial = new FakeSerialPort();
  const transport = await WindowsUsbPairingTransport.open("COM11", testOptions(() => serial));
  const pending = transport.request("proto-ver", Buffer.alloc(0), 100);
  serial.emit("error", new Error("serial read failed"));

  await assert.rejects(pending, /serial read failed/);
  assert.equal(serial.closed, true);
});
