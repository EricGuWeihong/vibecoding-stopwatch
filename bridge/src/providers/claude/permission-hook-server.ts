import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface ClaudePermissionHookServerOptions {
  readonly token: string;
  readonly maxRequestBytes?: number;
  /** `signal` aborts when the requesting connection closes before an answer. */
  readonly handle: (payload: unknown, signal: AbortSignal) => Promise<Readonly<Record<string, unknown>>>;
}

function validToken(token: string): boolean {
  return token.length >= 43 && token.length <= 256 && /^[A-Za-z0-9_-]+$/u.test(token);
}

export class ClaudePermissionHookServer {
  readonly #server: Server;
  readonly #token: string;
  readonly #maxRequestBytes: number;
  readonly #handlePermission: ClaudePermissionHookServerOptions["handle"];

  constructor(options: ClaudePermissionHookServerOptions) {
    if (!validToken(options.token)) throw new Error("Claude Hook token must be at least 256 random bits");
    this.#token = options.token;
    this.#maxRequestBytes = options.maxRequestBytes ?? 64 * 1024;
    if (this.#maxRequestBytes < 1_024 || this.#maxRequestBytes > 256 * 1024) {
      throw new Error("Invalid Claude Hook request limit");
    }
    this.#handlePermission = options.handle;
    this.#server = createServer((request, response) => void this.#handle(request, response));
  }

  async listen(port: number, host: "127.0.0.1" | "::1" = "127.0.0.1"): Promise<number> {
    if (!Number.isInteger(port) || port < 0 || port > 65535 || (port !== 0 && port < 1024)) {
      throw new Error("Claude Hook port must be zero for tests or an unprivileged TCP port");
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.#server.once("error", onError);
      this.#server.listen(port, host, () => {
        this.#server.off("error", onError);
        resolve();
      });
    });
    const address = this.#server.address();
    if (!address || typeof address === "string") throw new Error("Claude Hook server has no TCP address");
    return address.port;
  }

  async close(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((resolve, reject) => this.#server.close((error) => error ? reject(error) : resolve()));
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const remote = request.socket.remoteAddress ?? "";
    const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const authorization = request.headers.authorization ?? "";
    // Digests of equal length are compared, so neither the token nor even its
    // length influences how long the comparison takes.
    const authenticated = timingSafeEqual(
      createHash("sha256").update(authorization, "utf8").digest(),
      createHash("sha256").update(`Bearer ${this.#token}`, "utf8").digest());
    if (!loopback || request.method !== "POST" || request.url !== "/v1/claude/permission" || !authenticated ||
        request.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
      response.statusCode = 401;
      response.end();
      return;
    }
    // A Hook client that goes away - Claude exited, the Hook timed out, the
    // user answered on the desktop - must not leave its prompt on the Watch.
    const disconnected = new AbortController();
    const onClose = (): void => { if (!response.writableEnded) disconnected.abort(); };
    response.once("close", onClose);
    try {
      const body = await this.#readBody(request);
      const output = await this.#handlePermission(JSON.parse(body.toString("utf8")), disconnected.signal);
      if (disconnected.signal.aborted) return;
      response.statusCode = 200;
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(JSON.stringify(output));
    } catch {
      if (disconnected.signal.aborted) return;
      response.statusCode = 401;
      response.end();
    } finally {
      response.off("close", onClose);
    }
  }

  async #readBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > this.#maxRequestBytes) {
        request.destroy();
        throw new Error("Claude Hook request exceeds configured limit");
      }
      chunks.push(buffer);
    }
    if (total === 0) throw new Error("Claude Hook request is empty");
    return Buffer.concat(chunks, total);
  }
}
