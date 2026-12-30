import { randomUUID } from "node:crypto";
import { createConnection, type NetConnectOpts, type Socket } from "node:net";
import { TextDecoder } from "node:util";

type JsonObject = Record<string, unknown>;

/** Read-only contract inspection pinned to OpenAI.Codex_26.1021.3705.0:
 * .vite/build/application-network-startup-B4Wezh-6.js: ol/fl/ml/hl (pipe/framing).
 * .vite/build/src-Dl21kCYQ.js: NM/OM/Oe (client/router/method versions).
 * .vite/build/main-BPBEjAxi.js: new s.T("desktop", ...) verifies the client tag.
 * OM.registerClient reads params.clientType without an enum/schema validator.
 * We deliberately do NOT reproduce kM's router startup or NM's auto-reconnect.
 */
export const CODEX_DESKTOP_IPC_ENDPOINT = "\\\\.\\pipe\\codex-ipc";
export const DESKTOP_IPC_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const DESKTOP_IPC_MAX_PENDING_REQUESTS = 32;
export const DESKTOP_IPC_VERSIONS = Object.freeze({
  "thread-owner-discovery": 1,
  "thread-stream-following-changed": 1,
  "thread-stream-state-changed": 11,
  "thread-follower-command-approval-decision": 1,
  "thread-follower-file-approval-decision": 1,
});

export interface DesktopIpcClientOptions {
  /** Override only for offline fixtures; production connects to the existing pipe. */
  readonly endpoint?: string | NetConnectOpts;
  /** An already-connected or connecting socket, or an unconnected Socket. */
  readonly clientSocket?: Socket;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  /**
   * Runs before the production pipe is opened and must reject unless the
   * process serving it is Codex. A pipe name can be claimed by any program that
   * starts first, so nothing is sent until the server has been identified.
   * Not consulted for an injected socket or a non-pipe fixture endpoint.
   */
  readonly verifyServer?: (pipeName: string) => Promise<void>;
}

export interface DesktopIpcRequestOptions {
  readonly targetClientId?: string;
  readonly timeoutMs?: number;
  readonly version?: number;
}

interface PendingRequest {
  readonly method: string;
  readonly targetClientId?: string;
  readonly resolve: (response: JsonObject) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isClientIds(value: unknown): value is string[] | null | undefined {
  return value == null || (Array.isArray(value) && value.every(isString));
}

function timeoutMs(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error("Codex Desktop IPC timeout must be a positive timer-safe integer");
  }
  return value;
}

function methodVersion(method: string): number {
  return Object.hasOwn(DESKTOP_IPC_VERSIONS, method)
    ? (DESKTOP_IPC_VERSIONS as Readonly<Record<string, number>>)[method]!
    : 0;
}

export class DesktopIpcClient {
  readonly #options: DesktopIpcClientOptions;
  readonly #requestTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #subscribers = new Set<(event: JsonObject) => void>();
  readonly #closeHandlers = new Set<() => void>();
  readonly #header = Buffer.alloc(4);
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  #headerBytes = 0;
  #payload: Buffer | null = null;
  #payloadBytes = 0;
  #socket: Socket | null = null;
  #clientId: string | null = null;
  #closed = false;
  #connecting: Promise<void> | null = null;
  #connectReject: ((error: Error) => void) | null = null;
  #connectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DesktopIpcClientOptions = {}) {
    this.#options = options;
    this.#requestTimeoutMs = timeoutMs(options.requestTimeoutMs ?? 3_000);
    this.#connectTimeoutMs = timeoutMs(options.connectTimeoutMs ?? this.#requestTimeoutMs);
  }

  get clientId(): string | null {
    return this.#clientId;
  }

  connect(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Codex Desktop IPC client is closed"));
    if (this.#connecting) return this.#connecting;
    this.#connecting = new Promise<void>((resolve, reject) => {
      this.#connectReject = reject;
      this.#connectTimer = setTimeout(() => {
        this.#shutdown(new Error("Codex Desktop IPC connection/initialize timed out"));
      }, this.#connectTimeoutMs);
      const initialize = () => {
        if (this.#closed) return;
        void this.#sendRequest("initialize", { clientType: "desktop" }, { version: 0 })
          .then(() => {
            if (this.#closed) return;
            if (this.#connectTimer) clearTimeout(this.#connectTimer);
            this.#connectTimer = null;
            this.#connectReject = null;
            resolve();
          }, (error: Error) => this.#shutdown(error));
      };
      const endpoint = this.#options.endpoint ?? CODEX_DESKTOP_IPC_ENDPOINT;
      const open = (): void => {
      try {
        if (this.#closed) return;
        const socket = this.#options.clientSocket ?? (
          typeof endpoint === "string" ? createConnection(endpoint) : createConnection(endpoint)
        );
        this.#socket = socket;
        socket.on("data", this.#onData);
        socket.on("error", this.#onError);
        socket.once("end", this.#onEnd);
        socket.once("close", this.#onClose);
        socket.once("connect", initialize);
        if (this.#options.clientSocket && !socket.connecting) {
          if (!socket.pending && socket.writable && !socket.destroyed) {
            socket.off("connect", initialize);
            queueMicrotask(initialize);
          } else if (!socket.destroyed) {
            if (typeof endpoint === "string") socket.connect(endpoint);
            else socket.connect(endpoint);
          } else {
            this.#shutdown(new Error("Codex Desktop IPC injected socket is closed"));
          }
        }
      } catch {
        this.#shutdown(new Error("Codex Desktop IPC connection failed"));
      }
      };
      const verify = this.#options.verifyServer;
      if (verify && !this.#options.clientSocket && typeof endpoint === "string") {
        // The connect timer already running bounds this check as well.
        void Promise.resolve().then(() => verify(endpoint)).then(open, () => {
          this.#shutdown(new Error("Codex Desktop IPC server identity could not be verified"));
        });
      } else open();
    });
    return this.#connecting;
  }

  async request(method: string, params: JsonObject, options: DesktopIpcRequestOptions = {}): Promise<JsonObject> {
    this.#assertReady();
    if (method === "initialize") throw new Error("Codex Desktop IPC initialize is reserved for connect");
    return await this.#sendRequest(method, params, options);
  }

  broadcast(method: string, params: JsonObject, version: number, targetClientIds?: readonly string[]): void {
    this.#assertReady();
    this.#validateCall(method, params, version);
    if (targetClientIds !== undefined && !isClientIds(targetClientIds)) {
      throw new Error("Codex Desktop IPC invalid broadcast targets");
    }
    // Matches NM: an explicitly empty target list means send to nobody.
    if (targetClientIds?.length === 0) return;
    this.#write({ type: "broadcast", method, params, version, sourceClientId: this.#clientId, targetClientIds });
  }

  subscribe(handler: (event: JsonObject) => void): () => void {
    this.#subscribers.add(handler);
    return () => { this.#subscribers.delete(handler); };
  }

  onClose(handler: () => void): () => void {
    this.#closeHandlers.add(handler);
    return () => { this.#closeHandlers.delete(handler); };
  }

  close(): void {
    this.#shutdown(new Error("Codex Desktop IPC client closed"));
  }

  #assertReady(): void {
    if (this.#closed) throw new Error("Codex Desktop IPC client is closed");
    if (!this.#clientId) throw new Error("Codex Desktop IPC client is not initialized");
  }

  #validateCall(method: string, params: JsonObject, version: number): void {
    if (!isString(method) || !isObject(params) || !isVersion(version)) {
      throw new Error("Codex Desktop IPC invalid method, params, or version");
    }
  }

  async #sendRequest(method: string, params: JsonObject, options: DesktopIpcRequestOptions): Promise<JsonObject> {
    const version = options.version ?? methodVersion(method);
    this.#validateCall(method, params, version);
    const duration = timeoutMs(options.timeoutMs ?? this.#requestTimeoutMs);
    if (options.targetClientId !== undefined && !isString(options.targetClientId)) {
      throw new Error("Codex Desktop IPC invalid request target");
    }
    if (this.#pending.size >= DESKTOP_IPC_MAX_PENDING_REQUESTS) {
      throw new Error("Codex Desktop IPC pending request limit (32) exceeded");
    }
    const requestId = randomUUID();
    return await new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error(`Codex Desktop IPC request timed out: ${method}`));
      }, duration);
      this.#pending.set(requestId, { method, targetClientId: options.targetClientId, resolve, reject, timer });
      try {
        this.#write({
          type: "request", requestId, sourceClientId: this.#clientId ?? "initializing-client",
          version, method, params, targetClientId: options.targetClientId,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: duration }),
        });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(requestId);
        reject(error instanceof Error ? error : new Error("Codex Desktop IPC write failed"));
      }
    });
  }

  #write(message: JsonObject): void {
    const socket = this.#socket;
    if (this.#closed || !socket?.writable || socket.destroyed) {
      throw new Error("Codex Desktop IPC is not connected");
    }
    let json: string;
    try { json = JSON.stringify(message); }
    catch { throw new Error("Codex Desktop IPC message is not JSON serializable"); }
    const size = Buffer.byteLength(json, "utf8");
    if (size === 0 || size > DESKTOP_IPC_MAX_FRAME_BYTES) {
      throw new Error("Codex Desktop IPC frame exceeds 8 MiB limit");
    }
    // Also bound queued broadcasts when the receiver stops reading.
    if (socket.writableLength + size + 4 > DESKTOP_IPC_MAX_FRAME_BYTES + 4) {
      throw new Error("Codex Desktop IPC write queue exceeds 8 MiB limit");
    }
    const frame = Buffer.allocUnsafe(size + 4);
    frame.writeUInt32LE(size, 0);
    frame.write(json, 4, "utf8");
    socket.write(frame, (error) => { if (error) this.#shutdown(new Error("Codex Desktop IPC write failed")); });
  }

  readonly #onData = (chunk: Buffer): void => {
    try {
      let offset = 0;
      while (offset < chunk.length && !this.#closed) {
        if (!this.#payload) {
          const count = Math.min(4 - this.#headerBytes, chunk.length - offset);
          chunk.copy(this.#header, this.#headerBytes, offset, offset + count);
          this.#headerBytes += count;
          offset += count;
          if (this.#headerBytes < 4) return;
          const size = this.#header.readUInt32LE(0);
          this.#headerBytes = 0;
          if (size === 0 || size > DESKTOP_IPC_MAX_FRAME_BYTES) {
            throw new Error("Codex Desktop IPC invalid frame length (8 MiB limit)");
          }
          // The advertised length is checked BEFORE allocating payload storage.
          this.#payload = Buffer.allocUnsafe(size);
          this.#payloadBytes = 0;
        }
        const count = Math.min(this.#payload.length - this.#payloadBytes, chunk.length - offset);
        chunk.copy(this.#payload, this.#payloadBytes, offset, offset + count);
        offset += count;
        this.#payloadBytes += count;
        if (this.#payloadBytes < this.#payload.length) return;
        const payload = this.#payload;
        this.#payload = null;
        this.#payloadBytes = 0;
        let message: unknown;
        try { message = JSON.parse(this.#decoder.decode(payload)); }
        catch { throw new Error("Codex Desktop IPC invalid UTF-8/JSON frame"); }
        this.#dispatch(message);
      }
    } catch (error) {
      this.#shutdown(error instanceof Error ? error : new Error("Codex Desktop IPC invalid frame"));
    }
  };

  #dispatch(message: unknown): void {
    if (!isObject(message)) throw new Error("Codex Desktop IPC invalid envelope");
    switch (message.type) {
      case "response": {
        if (!isString(message.requestId)) throw new Error("Codex Desktop IPC invalid response ID");
        const pending = this.#pending.get(message.requestId);
        // Late, duplicate, and unsolicited response IDs must never settle another request.
        if (!pending) return;
        if (message.resultType === "error") {
          if (!isString(message.error)) throw new Error("Codex Desktop IPC invalid error response");
          clearTimeout(pending.timer);
          this.#pending.delete(message.requestId);
          pending.reject(new Error(`Codex Desktop IPC error: ${message.error}`));
          return;
        }
        if (message.resultType !== "success" || message.method !== pending.method ||
            !isString(message.handledByClientId) || !Object.hasOwn(message, "result")) {
          throw new Error("Codex Desktop IPC invalid/mismatched success response");
        }
        if (pending.targetClientId && message.handledByClientId !== pending.targetClientId) {
          throw new Error("Codex Desktop IPC response owner mismatch");
        }
        if (pending.method === "initialize") {
          if (!isObject(message.result) || !isString(message.result.clientId) ||
              message.result.clientId === "initializing-client" ||
              message.result.clientId !== message.handledByClientId) {
            throw new Error("Codex Desktop IPC invalid initialize client identity");
          }
          this.#clientId = message.result.clientId;
        }
        clearTimeout(pending.timer);
        this.#pending.delete(message.requestId);
        pending.resolve(message);
        return;
      }
      case "broadcast": {
        if (!isString(message.method) || !isString(message.sourceClientId) ||
            !isVersion(message.version) || !isObject(message.params) || !isClientIds(message.targetClientIds)) {
          throw new Error("Codex Desktop IPC invalid broadcast envelope");
        }
        if (message.targetClientIds != null && !message.targetClientIds.includes(this.#clientId ?? "")) return;
        for (const handler of [...this.#subscribers]) {
          // Consumer failures must not destroy transport or prevent other subscribers.
          try { void Promise.resolve(handler(message)).catch(() => {}); } catch { /* isolate subscriber */ }
        }
        return;
      }
      case "client-discovery-request": {
        if (!isString(message.requestId) || !isObject(message.request)) {
          throw new Error("Codex Desktop IPC invalid discovery envelope");
        }
        this.#write({ type: "client-discovery-response", requestId: message.requestId, response: { canHandle: false } });
        return;
      }
      case "request": {
        if (!isString(message.requestId) || !isString(message.method) || !isString(message.sourceClientId) ||
            !isVersion(message.version ?? 0) || !isObject(message.params)) {
          throw new Error("Codex Desktop IPC invalid incoming request envelope");
        }
        this.#write({
          type: "response", requestId: message.requestId, resultType: "error", error: "no-handler-for-request",
        });
        return;
      }
      default:
        throw new Error("Codex Desktop IPC unexpected message type");
    }
  }

  readonly #onError = (): void => { this.#shutdown(new Error("Codex Desktop IPC socket error")); };
  readonly #onEnd = (): void => { this.#shutdown(new Error("Codex Desktop IPC connection closed")); };
  readonly #onClose = (): void => { this.#shutdown(new Error("Codex Desktop IPC connection closed")); };

  #shutdown(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clientId = null;
    this.#payload = null;
    this.#payloadBytes = 0;
    this.#headerBytes = 0;
    if (this.#connectTimer) clearTimeout(this.#connectTimer);
    this.#connectTimer = null;
    this.#connectReject?.(error);
    this.#connectReject = null;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#socket?.off("data", this.#onData);
    // Retain the error listener to absorb a late socket write error after destroy.
    this.#socket?.destroy();
    const handlers = [...this.#closeHandlers];
    this.#closeHandlers.clear();
    this.#subscribers.clear();
    for (const handler of handlers) {
      try { void Promise.resolve(handler()).catch(() => {}); } catch { /* isolate close listener */ }
    }
  }
}
