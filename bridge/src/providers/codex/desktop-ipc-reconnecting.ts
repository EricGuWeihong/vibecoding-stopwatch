import { DesktopIpcClient, type DesktopIpcRequestOptions } from "./desktop-ipc-client.ts";

type JsonObject = Record<string, unknown>;
export const DESKTOP_IPC_RECONNECT_DELAY_MS = 3_000;
export const DESKTOP_IPC_CONNECT_ATTEMPT_TIMEOUT_MS = 3_000;

export interface DesktopIpcReconnectConnection {
  readonly clientId: string | null;
  connect(): Promise<void>;
  request(method: string, params: JsonObject, options?: DesktopIpcRequestOptions): Promise<JsonObject>;
  broadcast(method: string, params: JsonObject, version: number, targetClientIds?: readonly string[]): void | Promise<void>;
  subscribe(handler: (event: JsonObject) => void): () => void;
  onClose(handler: () => void): () => void;
  close(): void;
}

/** A one-shot timer returning its cancellation function; injectable for offline tests. */
export type DesktopIpcReconnectScheduler = (callback: () => void, delayMs: number) => () => void;
export interface DesktopIpcReconnectingOptions {
  readonly createClient?: () => DesktopIpcReconnectConnection;
  readonly schedule?: DesktopIpcReconnectScheduler;
}

interface Attempt {
  client: DesktopIpcReconnectConnection | null;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly cancelPending: Set<(error: Error) => void>;
  readonly unsubscribe: (() => void)[];
  cancelDeadline: (() => void) | null;
}

function schedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function ignoreFailure(callback: () => void): void {
  try { void Promise.resolve(callback()).catch(() => {}); } catch { /* isolate listener/cleanup */ }
}

/**
 * Lifecycle facade only: constructor is inert, each attempt creates a NEW client,
 * and the only automatic wire operation is that client's initialize handshake.
 * No discovery, following, RPC buffering, approval retry, router startup, or replay.
 */
export class ReconnectingDesktopIpcClient {
  readonly #createClient: () => DesktopIpcReconnectConnection;
  readonly #schedule: DesktopIpcReconnectScheduler;
  readonly #subscribers = new Set<(event: JsonObject) => void>();
  readonly #closeHandlers = new Set<() => void>();
  #active: Attempt | null = null;
  #cancelRetry: (() => void) | null = null;
  #ready = false;
  #started = false;
  #closed = false;

  constructor(options: DesktopIpcReconnectingOptions = {}) {
    this.#createClient = options.createClient ?? (() => new DesktopIpcClient());
    this.#schedule = options.schedule ?? schedule;
  }

  get ready(): boolean { return this.#ready && !this.#closed; }
  get clientId(): string | null { return this.ready ? this.#active?.client?.clientId ?? null : null; }

  /** Shares an in-flight attempt; rejection does not stop subsequent timed retries. */
  connect(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Codex Desktop IPC reconnecting client is closed"));
    if (this.ready) return Promise.resolve();
    if (this.#active) return this.#active.promise;
    // A runtime polling connect must not bypass the fixed retry backoff.
    if (this.#cancelRetry) return Promise.reject(new Error("Codex Desktop IPC is not ready (retry backoff)"));
    this.#started = true;
    return this.#startAttempt();
  }

  async request(method: string, params: JsonObject, options?: DesktopIpcRequestOptions): Promise<JsonObject> {
    const attempt = this.#readyAttempt();
    return await this.#forward(attempt, () => attempt.client!.request(method, params, options));
  }

  async broadcast(method: string, params: JsonObject, version: number, targetClientIds?: readonly string[]): Promise<void> {
    const attempt = this.#readyAttempt();
    await this.#forward(attempt, () => attempt.client!.broadcast(method, params, version, targetClientIds));
  }

  /** These subscriptions survive connection loss, unlike each underlying client's subscriptions. */
  subscribe(handler: (event: JsonObject) => void): () => void {
    if (!this.#closed) this.#subscribers.add(handler);
    return () => { this.#subscribers.delete(handler); };
  }

  onClose(handler: () => void): () => void {
    if (!this.#closed) this.#closeHandlers.add(handler);
    return () => { this.#closeHandlers.delete(handler); };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#started = false;
    this.#cancelRetry?.();
    this.#cancelRetry = null;
    if (this.#active) this.#endAttempt(this.#active, new Error("Codex Desktop IPC reconnecting client closed"));
    else this.#notifyClose();
    this.#subscribers.clear();
    this.#closeHandlers.clear();
  }

  #readyAttempt(): Attempt {
    if (this.#closed) throw new Error("Codex Desktop IPC reconnecting client is closed");
    if (!this.ready || !this.#active?.client) throw new Error("Codex Desktop IPC is not ready");
    return this.#active;
  }

  #forward<T>(attempt: Attempt, send: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cancel = (error: Error) => {
        if (settled) return;
        settled = true;
        attempt.cancelPending.delete(cancel);
        reject(error);
      };
      attempt.cancelPending.add(cancel);
      try {
        void Promise.resolve(send()).then((response) => {
          if (settled) return;
          if (this.#active !== attempt || !this.ready) {
            cancel(new Error("Codex Desktop IPC connection changed during operation"));
            return;
          }
          settled = true;
          attempt.cancelPending.delete(cancel);
          resolve(response);
        }, (error: unknown) => cancel(error instanceof Error ? error : new Error("Codex Desktop IPC operation failed")));
      } catch (error) {
        cancel(error instanceof Error ? error : new Error("Codex Desktop IPC operation failed"));
      }
      // Retain only in-flight cancellation callbacks, never settled RPC payloads or receipts.
    });
  }

  #startAttempt(): Promise<void> {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    // Background attempts must never produce unhandled rejections.
    void promise.catch(() => {});
    const attempt: Attempt = { client: null, promise, resolve, reject, cancelPending: new Set(), unsubscribe: [], cancelDeadline: null };
    this.#active = attempt;
    try {
      const client = this.#createClient();
      attempt.client = client;
      if (this.#active !== attempt) { ignoreFailure(() => client.close()); return promise; }
      attempt.unsubscribe.push(client.subscribe((event) => {
        if (this.#active !== attempt || this.#closed) return;
        for (const handler of [...this.#subscribers]) ignoreFailure(() => handler(event));
      }));
      attempt.unsubscribe.push(client.onClose(() => {
        this.#endAttempt(attempt, new Error("Codex Desktop IPC connection closed"));
      }));
      if (this.#active !== attempt) {
        for (const unsubscribe of attempt.unsubscribe.splice(0)) ignoreFailure(unsubscribe);
        return promise;
      }
      attempt.cancelDeadline = this.#schedule(() => {
        this.#endAttempt(attempt, new Error("Codex Desktop IPC connect attempt timed out"));
      }, DESKTOP_IPC_CONNECT_ATTEMPT_TIMEOUT_MS);
      void Promise.resolve(client.connect()).then(() => {
        if (this.#active !== attempt || this.#closed) return;
        if (!client.clientId) {
          this.#endAttempt(attempt, new Error("Codex Desktop IPC initialize did not return a client identity"));
          return;
        }
        attempt.cancelDeadline?.();
        attempt.cancelDeadline = null;
        this.#ready = true;
        attempt.resolve();
      }, (error: unknown) => {
        this.#endAttempt(attempt, error instanceof Error ? error : new Error("Codex Desktop IPC connect failed"));
      });
    } catch (error) {
      this.#endAttempt(attempt, error instanceof Error ? error : new Error("Codex Desktop IPC connect failed"));
    }
    return promise;
  }

  #endAttempt(attempt: Attempt, error: Error): void {
    if (this.#active !== attempt) return;
    // Invalidate generation before cleanup/notification so stale callbacks cannot reopen or publish.
    this.#active = null;
    this.#ready = false;
    attempt.cancelDeadline?.();
    attempt.cancelDeadline = null;
    for (const unsubscribe of attempt.unsubscribe.splice(0)) ignoreFailure(unsubscribe);
    attempt.reject(error);
    for (const cancel of [...attempt.cancelPending]) cancel(error);
    if (attempt.client) ignoreFailure(() => attempt.client!.close());
    if (!this.#closed && this.#started && !this.#cancelRetry) {
      this.#cancelRetry = this.#schedule(() => {
        this.#cancelRetry = null;
        if (!this.#closed && this.#started && !this.#active) void this.#startAttempt().catch(() => {});
      }, DESKTOP_IPC_RECONNECT_DELAY_MS);
    }
    this.#notifyClose();
  }

  #notifyClose(): void {
    // Do not clear this set on disconnect: provider must cancel its own pending state each time.
    for (const handler of [...this.#closeHandlers]) ignoreFailure(handler);
  }
}

export { ReconnectingDesktopIpcClient as DesktopIpcReconnectingClient };
