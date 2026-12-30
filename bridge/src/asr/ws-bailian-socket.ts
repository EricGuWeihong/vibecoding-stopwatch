import WebSocket, { type RawData } from "ws";

import type { BailianRealtimeSocket, BailianRealtimeSocketFactory } from "./bailian-realtime-sink.ts";

interface PendingReceive {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * The byte cap is the memory bound; the count only guards against a flood of
 * tiny events. At 64 it was reached by an ordinary recording - the service
 * emits a partial result every few hundred milliseconds - and overrunning it
 * terminates the socket, so it has to leave room for a reader that drains
 * between uploads rather than on every event.
 */
const MAX_QUEUED_EVENTS = 512;
const MAX_QUEUED_EVENT_BYTES = 256 * 1024;

class WsBailianRealtimeSocket implements BailianRealtimeSocket {
  readonly #socket: WebSocket;
  readonly #messages: unknown[] = [];
  readonly #messageBytes: number[] = [];
  #queuedBytes = 0;
  readonly #waiting: PendingReceive[] = [];
  #terminalError: Error | null = null;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.#fail(new Error("Bailian returned an unexpected binary server event"));
        return;
      }
      try {
        const bytes = Array.isArray(data) ? Buffer.concat(data)
          : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const value = JSON.parse(bytes.toString("utf8"));
        const pending = this.#waiting.shift();
        if (pending) {
          if (pending.timer) clearTimeout(pending.timer);
          pending.resolve(value);
        }
        else {
          if (this.#messages.length >= MAX_QUEUED_EVENTS ||
              this.#queuedBytes + bytes.byteLength > MAX_QUEUED_EVENT_BYTES) {
            this.#fail(new Error("Bailian event queue exceeded its limit"));
            this.#socket.terminate();
            return;
          }
          this.#messages.push(value);
          this.#messageBytes.push(bytes.byteLength);
          this.#queuedBytes += bytes.byteLength;
        }
      } catch {
        this.#fail(new Error("Bailian returned invalid JSON"));
      }
    });
    socket.on("error", () => this.#fail(new Error("Bailian WebSocket failed")));
    // The close code and reason are how the service reports a rejected
    // run-task; discarding them turned every server-side refusal into an
    // indistinguishable "socket is not open".
    socket.on("close", (code: number, reason: Buffer) => this.#fail(
      new Error(`Bailian WebSocket closed (${code}${reason?.length ? `: ${reason.toString("utf8").slice(0, 200)}` : ""})`)));
  }

  /**
   * How many events have already arrived and not been read.
   *
   * Lets a caller drain what is there without arming a timeout it would then
   * have to treat as an ordinary outcome: `receive()` on an empty queue can only
   * wait, and waiting is exactly what a mid-recording drain must not do.
   */
  get pending(): number { return this.#messages.length; }

  sendText(value: string): Promise<void> { return this.#send(value, false); }
  sendBinary(value: Uint8Array): Promise<void> { return this.#send(value, true); }

  receive(timeoutMs = 45_000): Promise<unknown> {
    const value = this.#messages.shift();
    if (value !== undefined) {
      this.#queuedBytes -= this.#messageBytes.shift() ?? 0;
      return Promise.resolve(value);
    }
    if (this.#terminalError) return Promise.reject(this.#terminalError);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
      return Promise.reject(new Error("Invalid Bailian receive timeout"));
    }
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingReceive = { resolve, reject };
      pending.timer = setTimeout(() => {
        const index = this.#waiting.indexOf(pending);
        if (index >= 0) this.#waiting.splice(index, 1);
        reject(new Error("Bailian WebSocket receive timed out"));
      }, timeoutMs);
      this.#waiting.push(pending);
    });
  }

  async close(): Promise<void> {
    if (this.#socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.#socket.terminate(); resolve(); }, 1_500);
      this.#socket.once("close", () => { clearTimeout(timer); resolve(); });
      this.#socket.close(1000, "voice complete");
    });
  }

  #send(value: string | Uint8Array, binary: boolean): Promise<void> {
    // Prefer the recorded terminal error: when the service refuses a run-task it
    // closes the socket, and reporting only "not open" hides why.
    if (this.#terminalError) return Promise.reject(this.#terminalError);
    if (this.#socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Bailian WebSocket is not open"));
    return new Promise<void>((resolve, reject) => {
      this.#socket.send(value, { binary }, (error?: Error) => error ? reject(error) : resolve());
    });
  }

  #fail(error: Error): void {
    if (!this.#terminalError) this.#terminalError = error;
    for (const pending of this.#waiting.splice(0)) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(this.#terminalError);
    }
    this.#messages.length = 0;
    this.#messageBytes.length = 0;
    this.#queuedBytes = 0;
  }
}

export class WsBailianSocketFactory implements BailianRealtimeSocketFactory {
  readonly #handshakeTimeoutMs: number;
  readonly #maxPayloadBytes: number;
  readonly #allowInsecureLocalhost: boolean;

  constructor(options: { readonly handshakeTimeoutMs?: number; readonly maxPayloadBytes?: number;
                          readonly allowInsecureLocalhost?: boolean } = {}) {
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
    this.#maxPayloadBytes = options.maxPayloadBytes ?? 64 * 1024;
    this.#allowInsecureLocalhost = options.allowInsecureLocalhost ?? false;
  }

  connect(options: { readonly url: URL; readonly headers: Readonly<Record<string, string>> }): Promise<BailianRealtimeSocket> {
    const allowedLocalTest = this.#allowInsecureLocalhost && options.url.protocol === "ws:" &&
      (options.url.hostname === "127.0.0.1" || options.url.hostname === "localhost");
    if (options.url.protocol !== "wss:" && !allowedLocalTest) {
      throw new Error("Bailian WebSocket must use wss");
    }
    return new Promise<BailianRealtimeSocket>((resolve, reject) => {
      const socket = new WebSocket(options.url, {
        headers: options.headers, handshakeTimeout: this.#handshakeTimeoutMs,
        maxPayload: this.#maxPayloadBytes, perMessageDeflate: false, followRedirects: false,
      });
      let settled = false;
      const fail = (): void => {
        if (settled) return;
        settled = true;
        socket.terminate();
        reject(new Error("Bailian WebSocket handshake failed"));
      };
      socket.once("error", fail);
      socket.once("unexpected-response", fail);
      socket.once("open", () => {
        settled = true;
        socket.off("error", fail);
        socket.off("unexpected-response", fail);
        resolve(new WsBailianRealtimeSocket(socket));
      });
    });
  }
}
