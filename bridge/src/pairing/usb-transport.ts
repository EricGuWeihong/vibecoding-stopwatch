import { open, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type { ReadStream } from "node:fs";

import { PairingUsbFrameDecoder, encodePairingUsbFrame, type PairingUsbFrame } from "./usb-frame.ts";

export interface PairingRequestTransport {
  request(endpoint: string, payload: Uint8Array, timeoutMs?: number): Promise<Buffer>;
  close(): Promise<void>;
}

interface PendingRequest {
  readonly requestId: number;
  readonly endpoint: string;
  readonly resolve: (payload: Buffer) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function normalizeSerialPath(path: string): string {
  if (process.platform === "win32" && /^COM\d+$/iu.test(path)) return `\\\\.\\${path.toUpperCase()}`;
  if (!path || /[\x00\r\n]/u.test(path)) throw new Error("invalid USB pairing port");
  return path;
}

export class NodeUsbPairingTransport implements PairingRequestTransport {
  readonly #handle: FileHandle;
  readonly #stream: ReadStream;
  readonly #decoder = new PairingUsbFrameDecoder();
  readonly #sessionId: number;
  #nextRequestId = 1;
  #pending: PendingRequest | null = null;
  #closed = false;

  private constructor(handle: FileHandle) {
    this.#handle = handle;
    this.#stream = handle.createReadStream({ autoClose: false, highWaterMark: 512 });
    let sessionId = 0;
    while (sessionId === 0 || sessionId === 0xffffffff) sessionId = randomBytes(4).readUInt32BE(0);
    this.#sessionId = sessionId;
    this.#stream.on("data", (chunk) => this.#onData(chunk));
    this.#stream.on("error", (error) => this.#fail(error instanceof Error ? error : new Error("USB read failed")));
    this.#stream.on("close", () => this.#fail(new Error("USB pairing port closed")));
  }

  static async open(path: string): Promise<NodeUsbPairingTransport> {
    const handle = await open(normalizeSerialPath(path), "r+");
    return new NodeUsbPairingTransport(handle);
  }

  async request(endpoint: string, payload: Uint8Array, timeoutMs = 7000): Promise<Buffer> {
    if (this.#closed) throw new Error("USB pairing transport is closed");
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
        if (this.#pending?.requestId === requestId) this.#pending = null;
        reject(new Error(`USB pairing request timed out at ${endpoint}`));
      }, timeoutMs);
      this.#pending = { requestId, endpoint, resolve, reject, timer };
    });
    try {
      let offset = 0;
      while (offset < frame.byteLength) {
        const { bytesWritten } = await this.#handle.write(frame, offset, frame.byteLength - offset, null);
        if (bytesWritten <= 0) throw new Error("USB pairing write made no progress");
        offset += bytesWritten;
      }
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error("USB pairing write failed"));
    }
    return response;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#fail(new Error("USB pairing transport closed"));
    this.#stream.destroy();
    await this.#handle.close().catch(() => undefined);
  }

  #onData(chunk: string | Buffer): void {
    const frames = this.#decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    for (const frame of frames) this.#acceptFrame(frame);
  }

  #acceptFrame(frame: PairingUsbFrame): void {
    const pending = this.#pending;
    if (!pending || frame.kind !== 2 || frame.sessionId !== this.#sessionId ||
        frame.requestId !== pending.requestId || frame.endpoint !== pending.endpoint) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    if (frame.status !== 0) {
      pending.reject(new Error(`Watch rejected ${frame.endpoint} with ESP error ${frame.status}`));
    } else {
      pending.resolve(frame.payload);
    }
  }

  #fail(error: Error): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }
}
