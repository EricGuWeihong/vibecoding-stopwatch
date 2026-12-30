import { randomBytes } from "node:crypto";

import { PairingUsbFrameDecoder, encodePairingUsbFrame, type PairingUsbFrame } from "./usb-frame.ts";
import type { PairingRequestTransport } from "./usb-transport.ts";

export interface WindowsSerialPortOptions {
  readonly path: string;
  readonly baudRate: 115200;
  readonly dataBits: 8;
  readonly stopBits: 1;
  readonly parity: "none";
  readonly autoOpen: false;
  readonly rtscts: false;
  readonly xon: false;
  readonly xoff: false;
  readonly xany: false;
}

export interface WindowsSerialPort {
  on(event: "data" | "error" | "close", listener: (...arguments_: unknown[]) => void): this;
  open(callback: (error?: Error | null) => void): void;
  set(options: { dtr?: boolean; rts?: boolean }, callback: (error?: Error | null) => void): void;
  write(data: Uint8Array, callback: (error?: Error | null) => void): void;
  drain(callback: (error?: Error | null) => void): void;
  close(callback: (error?: Error | null) => void): void;
}

export interface WindowsUsbPairingTransportOptions {
  readonly serialFactory?: (options: WindowsSerialPortOptions) => WindowsSerialPort;
  readonly openTimeoutMs?: number;
  readonly controlTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
}

interface PendingRequest {
  readonly requestId: number;
  readonly endpoint: string;
  readonly resolve: (payload: Buffer) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Deadlines {
  readonly open: number;
  readonly control: number;
  readonly write: number;
  readonly drain: number;
}

const DEFAULT_DEADLINES: Deadlines = { open: 3000, control: 1000, write: 3000, drain: 3000 };

function timeout(value: number | undefined, fallback: number, stage: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 10 || resolved > 30000) throw new Error(`invalid Windows USB ${stage} timeout`);
  return resolved;
}

function serialSettings(path: string): WindowsSerialPortOptions {
  if (!/^COM\d+$/iu.test(path)) throw new Error("invalid Windows USB pairing port");
  return {
    path: path.toUpperCase(),
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    autoOpen: false,
    rtscts: false,
    xon: false,
    xoff: false,
    xany: false,
  };
}

async function createNativeSerialPort(options: WindowsSerialPortOptions): Promise<WindowsSerialPort> {
  const { SerialPort } = await import("serialport");
  return new SerialPort(options) as unknown as WindowsSerialPort;
}

export class WindowsUsbPairingTransport implements PairingRequestTransport {
  readonly #serial: WindowsSerialPort;
  readonly #deadlines: Deadlines;
  readonly #decoder = new PairingUsbFrameDecoder();
  readonly #sessionId: number;
  #nextRequestId = 1;
  #pending: PendingRequest | null = null;
  #closed = false;
  #closePromise: Promise<void> | null = null;

  private constructor(serial: WindowsSerialPort, deadlines: Deadlines) {
    this.#serial = serial;
    this.#deadlines = deadlines;
    let sessionId = 0;
    while (sessionId === 0 || sessionId === 0xffffffff) sessionId = randomBytes(4).readUInt32BE(0);
    this.#sessionId = sessionId;
    this.#serial.on("data", (chunk) => this.#onData(chunk));
    this.#serial.on("error", (error) => this.#abort(error instanceof Error ? error : new Error("Windows USB serial error")));
    this.#serial.on("close", () => this.#abort(new Error("Windows USB pairing port closed")));
  }

  static async open(port: string, options: WindowsUsbPairingTransportOptions = {}): Promise<WindowsUsbPairingTransport> {
    const deadlines: Deadlines = {
      open: timeout(options.openTimeoutMs, DEFAULT_DEADLINES.open, "open"),
      control: timeout(options.controlTimeoutMs, DEFAULT_DEADLINES.control, "control"),
      write: timeout(options.writeTimeoutMs, DEFAULT_DEADLINES.write, "write"),
      drain: timeout(options.drainTimeoutMs, DEFAULT_DEADLINES.drain, "drain"),
    };
    const settings = serialSettings(port);
    const serial = options.serialFactory ? options.serialFactory(settings) : await createNativeSerialPort(settings);
    const transport = new WindowsUsbPairingTransport(serial, deadlines);
    try {
      await transport.#call("open", deadlines.open, (done) => transport.#serial.open(done));
      await transport.#call("control", deadlines.control, (done) => transport.#serial.set({ dtr: false, rts: false }, done));
      return transport;
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  async request(endpoint: string, payload: Uint8Array, timeoutMs = 7000): Promise<Buffer> {
    if (this.#closed) throw new Error("Windows USB pairing transport is closed");
    if (this.#pending) throw new Error("USB pairing requests must be sequential");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) throw new Error("invalid pairing timeout");
    const requestId = this.#nextRequestId++;
    if (this.#nextRequestId > 0xffffffff) this.#nextRequestId = 1;
    const frame = encodePairingUsbFrame({
      kind: 1,
      sessionId: this.#sessionId,
      requestId,
      status: 0,
      endpoint,
      payload: Buffer.from(payload),
    });
    const response = new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.requestId !== requestId) return;
        this.#fail(new Error(`Windows USB response timed out at ${endpoint}`));
        void this.close();
      }, timeoutMs);
      this.#pending = { requestId, endpoint, resolve, reject, timer };
    });
    try {
      await this.#call("write", this.#deadlines.write, (done) => this.#serial.write(frame, done));
      await this.#call("drain", this.#deadlines.drain, (done) => this.#serial.drain(done));
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error("Windows USB pairing write failed"));
      await this.close();
    }
    return response;
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#fail(new Error("Windows USB pairing transport closed"));
    this.#closePromise = this.#call("close", this.#deadlines.control, (done) => this.#serial.close(done)).catch(() => undefined);
    return this.#closePromise;
  }

  #call(stage: string, timeoutMs: number, invoke: (done: (error?: Error | null) => void) => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error(`Windows USB ${stage} timed out`)), timeoutMs);
      try {
        invoke(finish);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(`Windows USB ${stage} failed`));
      }
    });
  }

  #onData(chunk: unknown): void {
    if (!(chunk instanceof Uint8Array)) return;
    for (const frame of this.#decoder.push(chunk)) this.#acceptFrame(frame);
  }

  #acceptFrame(frame: PairingUsbFrame): void {
    const pending = this.#pending;
    if (!pending || frame.kind !== 2 || frame.sessionId !== this.#sessionId ||
        frame.requestId !== pending.requestId || frame.endpoint !== pending.endpoint) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    if (frame.status !== 0) pending.reject(new Error(`Watch rejected ${frame.endpoint} with ESP error ${frame.status}`));
    else pending.resolve(frame.payload);
  }

  #abort(error: Error): void {
    this.#fail(error);
    void this.close();
  }

  #fail(error: Error): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }
}
