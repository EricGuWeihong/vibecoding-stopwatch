import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";

/**
 * Test double for the companion's HTTP endpoint. It implements the server half
 * of the challenge-response protocol from the written specification, without
 * importing the client under test, so both directions are checked against an
 * independent implementation.
 */
export const TEST_COMPANION_TOKEN = randomBytes(32).toString("base64url");

export interface FakeCompanionRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface FakeCompanionReply {
  readonly status?: number;
  /** JSON-serialized unless it is a Buffer or a string. */
  readonly body: unknown;
}

export interface FakeCompanionOptions {
  readonly token?: string;
  readonly handle: (request: FakeCompanionRequest) => Promise<FakeCompanionReply> | FakeCompanionReply;
  /**
   * Path prefixes this companion has no route for. Like the real one, it answers
   * them with an unsigned 404 before looking at the authentication (an older
   * companion without, for example, the question or mark-read endpoints).
   */
  readonly unrouted?: readonly string[];
  /** Deliberate protocol violations. */
  readonly fault?: "wrong-server-proof" | "wrong-response-proof" | "missing-response-proof" | "legacy-0.1.7" |
    /** Lose the first N challenges before they are used, as a flooded challenge table would. */
    "lost-challenge-once" | "lost-challenge-always" |
    /** Advertise another lifetime than the one the proof covers. */
    "altered-lifetime";
}

export interface FakeCompanionLog {
  /** Every HTTP request, including challenges. */
  readonly requests: FakeCompanionRequest[];
  /** Requests that passed authentication and reached `handle`. */
  readonly handled: FakeCompanionRequest[];
}

function mac(key: Buffer, fields: readonly string[]): string {
  return createHmac("sha256", key).update(fields.join("\n"), "utf8").digest("base64url");
}

function sha256Hex(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export async function withCompanionServer(
  options: FakeCompanionOptions,
  run: (port: number, log: FakeCompanionLog) => Promise<void>,
): Promise<void> {
  const key = createHmac("sha256", options.token ?? TEST_COMPANION_TOKEN).update("vibecoding-dsh-companion auth-key v1").digest();
  const wrongKey = randomBytes(32);
  const challenges = new Map<string, { clientNonce: string; serverNonce: string }>();
  const log: FakeCompanionLog = { requests: [], handled: [] };
  let challengesToLose = options.fault === "lost-challenge-once" ? 1 : options.fault === "lost-challenge-always" ? Infinity : 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const seen: FakeCompanionRequest = { method: request.method ?? "", url: request.url ?? "",
          headers: request.headers, body: Buffer.concat(chunks) };
        log.requests.push(seen);
        const send = (status: number, payload: Buffer, proof?: string) => {
          response.writeHead(status, { "content-type": "application/json; charset=utf-8",
            ...(proof === undefined ? {} : { "x-vibecoding-proof": proof }) });
          response.end(payload);
        };
        if (options.fault === "legacy-0.1.7") {
          // 0.1.7 knows no challenge endpoint and answers NOT_FOUND before checking credentials.
          send(seen.url === "/v1/auth/challenge" ? 404 : 401,
            Buffer.from(JSON.stringify({ protocolVersion: "2", error: { code: "NOT_FOUND", message: "endpoint not found" } })));
          return;
        }
        if (options.unrouted?.some((prefix) => seen.url.startsWith(prefix))) {
          send(404, Buffer.from(JSON.stringify({ protocolVersion: "2", error: { code: "NOT_FOUND", message: "endpoint not found" } })));
          return;
        }
        if (seen.url === "/v1/auth/challenge") {
          const hello = JSON.parse(seen.body.toString("utf8")) as { protocolVersion?: unknown; clientNonce?: unknown };
          if (seen.method !== "POST" || hello.protocolVersion !== "2" || typeof hello.clientNonce !== "string" ||
              !/^[A-Za-z0-9_-]{43}$/u.test(hello.clientNonce)) { send(400, Buffer.from("{}")); return; }
          const challengeId = randomBytes(16).toString("base64url");
          const serverNonce = randomBytes(32).toString("base64url");
          if (challengesToLose > 0) challengesToLose -= 1;
          else challenges.set(challengeId, { clientNonce: hello.clientNonce, serverNonce });
          send(200, Buffer.from(JSON.stringify({ protocolVersion: "2", scheme: "hmac-sha256-v1", companionVersion: "0.1.8",
            challengeId, serverNonce, expiresInMs: options.fault === "altered-lifetime" ? 60_000 : 10_000,
            serverProof: mac(options.fault === "wrong-server-proof" ? wrongKey : key,
              ["server-hello v1", "2", "hmac-sha256-v1", challengeId, hello.clientNonce, serverNonce, "10000"]) })));
          return;
        }
        const header = /^VibeCoding-HMAC-SHA256 challenge=([A-Za-z0-9_-]{22}), proof=([A-Za-z0-9_-]{43})$/u
          .exec(seen.headers.authorization ?? "");
        const challenge = header ? challenges.get(header[1]!) : undefined;
        if (header) challenges.delete(header[1]!);
        if (!header || !challenge || header[2] !== mac(key, ["request v1", header[1]!, challenge.clientNonce,
          challenge.serverNonce, seen.method, seen.url, sha256Hex(seen.body)])) {
          send(401, Buffer.from(JSON.stringify({ protocolVersion: "2", error: { code: "UNAUTHORIZED", message: "unauthorized" } })));
          return;
        }
        log.handled.push(seen);
        const reply = await options.handle(seen);
        const status = reply.status ?? 200;
        const payload = Buffer.isBuffer(reply.body) ? reply.body
          : Buffer.from(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), "utf8");
        const proof = mac(options.fault === "wrong-response-proof" ? wrongKey : key,
          ["response v1", header[1]!, challenge.clientNonce, challenge.serverNonce, String(status), sha256Hex(payload)]);
        send(status, payload, options.fault === "missing-response-proof" ? undefined : proof);
      })().catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no port");
  try {
    await run(address.port, log);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
