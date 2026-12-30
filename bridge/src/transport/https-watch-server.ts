import { createServer, type Server, type ServerOptions } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";

import { DEFAULT_MAX_ENVELOPE_BYTES } from "../protocol/bridge-envelope.ts";
import { WatchExchangeRejection, type WatchExchangeService } from "../service/watch-exchange-service.ts";
import { AuthFailureLimiter, type AuthFailureLimiterOptions } from "./auth-failure-limiter.ts";

export interface HttpsWatchServerOptions {
  readonly tls: ServerOptions;
  readonly exchangeService: WatchExchangeService;
  readonly maxRequestBytes?: number;
  /** Must stay below `headersTimeoutMs`, which bounds it. */
  readonly keepAliveTimeoutMs?: number;
  /** Open connections accepted at once. One Watch uses one; the rest is headroom. */
  readonly maxConnections?: number;
  /** Time allowed for a request's headers to arrive. */
  readonly headersTimeoutMs?: number;
  /** Time allowed for a whole request, headers and body, to arrive. */
  readonly requestTimeoutMs?: number;
  /** Time allowed for a TLS handshake to complete. */
  readonly handshakeTimeoutMs?: number;
  /** Per-address limit on requests that fail authentication. */
  readonly authFailureLimit?: AuthFailureLimiterOptions;
  /**
   * The Watch gives each exchange a bounded timeout and reports only a generic
   * failure, so a response that is slow, oversized or never written looks
   * identical here to one the device accepted.
   */
  readonly onExchangeServed?: (event: {
    readonly requestBytes: number;
    readonly responseBytes: number;
    readonly durationMs: number;
    readonly statusCode: number;
  }) => void;
}

export class HttpsWatchServer {
  readonly #server: Server;
  readonly #exchangeService: WatchExchangeService;
  readonly #maxRequestBytes: number;
  readonly #options: HttpsWatchServerOptions;
  readonly #limiter: AuthFailureLimiter;

  constructor(options: HttpsWatchServerOptions) {
    this.#options = options;
    this.#exchangeService = options.exchangeService;
    this.#maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_ENVELOPE_BYTES;
    this.#limiter = new AuthFailureLimiter(options.authFailureLimit);
    // Every limit below bounds what a peer can hold open before it has proved
    // it owns a pairing key. Node's defaults are generous because they serve
    // browsers; this server has exactly one kind of client.
    this.#server = createServer({
      ...options.tls,
      handshakeTimeout: options.handshakeTimeoutMs ?? 10_000,
    }, (request, response) => void this.#handle(request, response));
    this.#server.maxConnections = options.maxConnections ?? 32;
    this.#server.requestTimeout = options.requestTimeoutMs ?? 60_000;
    this.#server.headersTimeout = options.headersTimeoutMs ?? 35_000;
    // A handshake that fails or stalls is simply dropped; without a listener
    // Node would leave the socket to the default handler.
    this.#server.on("tlsClientError", (_error, socket) => { socket.destroy(); });
    // The device holds one TLS connection open for every exchange and goes quiet
    // for as long as an answer takes: 6.3 seconds between voice.finish and
    // voice.submit in a measured session, past Node's 5 second default. The
    // server then closes the socket while the device still believes it owns it,
    // and its next write fails as a transport error - which the Watch reports as
    // a disconnect and turns into a cancelled recording.
    this.#server.keepAliveTimeout = options.keepAliveTimeoutMs ?? 30_000;
  }

  async listen(port: number, host = "127.0.0.1"): Promise<void> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("Bridge HTTPS port must be an unprivileged TCP port");
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.#server.once("error", onError);
      this.#server.listen(port, host, () => {
        this.#server.off("error", onError);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => error ? reject(error) : resolve());
    });
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const startedAt = Date.now();
    const remote = request.socket.remoteAddress;
    if (this.#limiter.blocked(remote)) {
      // Refused before the body is read or any key is looked up, and the
      // connection is not kept: an address over its limit gets nothing to probe.
      response.statusCode = 429;
      response.setHeader("Retry-After", String(this.#limiter.retryAfterSeconds(remote)));
      response.setHeader("Connection", "close");
      response.end(() => {
        this.#options.onExchangeServed?.({
          requestBytes: 0, responseBytes: 0, durationMs: Date.now() - startedAt, statusCode: 429,
        });
        request.socket.destroy();
      });
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/watch/exchange") {
      this.#limiter.recordFailure(remote);
      response.statusCode = 404;
      response.end();
      return;
    }
    if (request.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
      this.#limiter.recordFailure(remote);
      response.statusCode = 415;
      response.end();
      return;
    }
    let requestBytes = 0;
    try {
      const body = await this.#readBody(request);
      requestBytes = body.byteLength;
      const result = await this.#exchangeService.exchange(body, "wifi");
      this.#limiter.recordSuccess(remote);
      response.statusCode = 200;
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      // Report only once the response has actually been flushed to the socket:
      // "handler returned" and "device received" are not the same event.
      response.end(result, () => this.#options.onExchangeServed?.({
        requestBytes, responseBytes: result.byteLength,
        durationMs: Date.now() - startedAt, statusCode: 200,
      }));
    } catch (error) {
      // Authentication, pairing, replay, and parse failures intentionally share one response.
      // Only failures attributable to the peer count towards its limit: an internal
      // error while serving an authenticated Watch (a snapshot source throwing, say)
      // must not lock that Watch out. A body that could not even be read counts.
      const internal = requestBytes > 0 && !(error instanceof WatchExchangeRejection);
      if (!internal) this.#limiter.recordFailure(remote);
      response.statusCode = 401;
      response.end(() => this.#options.onExchangeServed?.({
        requestBytes, responseBytes: 0, durationMs: Date.now() - startedAt, statusCode: 401,
      }));
    }
  }

  async #readBody(request: IncomingMessage): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > this.#maxRequestBytes) {
        request.destroy();
        throw new Error("Request exceeds configured size limit");
      }
      chunks.push(buffer);
    }
    if (total === 0) throw new Error("Request body is empty");
    return Buffer.concat(chunks, total);
  }
}
