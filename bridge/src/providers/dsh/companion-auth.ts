import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";

import { assertHighEntropyToken } from "./companion-token.ts";

/**
 * Client side of the companion's mutual challenge-response authentication
 * (companion 0.1.8+). The token never leaves this process: it only keys HMACs.
 *
 *   1. POST /v1/auth/challenge {protocolVersion, clientNonce}
 *        -> {challengeId, serverNonce, serverProof, ...}
 *      The server proof is checked before anything else is sent, so a program
 *      that merely occupies the port receives no command, draft or decision.
 *   2. The real request carries
 *        authorization: VibeCoding-HMAC-SHA256 challenge=<id>, proof=<mac>
 *      where the proof covers both nonces, the method, the request target and
 *      the SHA-256 of the body.
 *   3. The response must carry x-vibecoding-proof over its status and body.
 *
 * The server proof also covers the protocol version, the scheme and the
 * challenge lifetime, so none of the fields this client acts on can be altered.
 * A challenge is valid for one request and for ten seconds. If the companion
 * answers 401 without a proof, the challenge was lost before it was used (it
 * expired or was pushed out of the companion's table) and the request was not
 * processed; the exchange is then repeated once with a new challenge.
 */
export const DSH_COMPANION_MINIMUM_VERSION = "0.1.8";
const CHALLENGE_PATH = "/v1/auth/challenge";
const SCHEME = "hmac-sha256-v1";
const HEADER_SCHEME = "VibeCoding-HMAC-SHA256";
const RESPONSE_PROOF_HEADER = "x-vibecoding-proof";
const NONCE = /^[A-Za-z0-9_-]{43}$/u;
const CHALLENGE_ID = /^[A-Za-z0-9_-]{22}$/u;

export type DshCompanionAuthFailure = "outdated_companion" | "server_unverified" | "response_unverified" | "challenge_failed";

export class DshCompanionAuthError extends Error {
  readonly failure: DshCompanionAuthFailure;
  /** For response_unverified: the HTTP status of the discarded, unsigned response. */
  readonly httpStatus?: number;
  constructor(failure: DshCompanionAuthFailure, message: string, httpStatus?: number) {
    super(message);
    this.name = "DshCompanionAuthError";
    this.failure = failure;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

export function deriveCompanionAuthKey(token: string): Buffer {
  assertHighEntropyToken(token);
  return createHmac("sha256", token).update("vibecoding-dsh-companion auth-key v1").digest();
}

function mac(key: Buffer, fields: readonly string[]): string {
  return createHmac("sha256", key).update(fields.join("\n"), "utf8").digest("base64url");
}

function sha256Hex(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function sameProof(supplied: unknown, expected: string): boolean {
  if (typeof supplied !== "string") return false;
  const left = Buffer.from(supplied, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

interface Nonces { readonly challengeId: string; readonly clientNonce: string; readonly serverNonce: string }

export const companionAuthMac = {
  serverProof: (key: Buffer, n: Nonces, expiresInMs: number): string =>
    mac(key, ["server-hello v1", "2", SCHEME, n.challengeId, n.clientNonce, n.serverNonce, String(expiresInMs)]),
  requestProof: (key: Buffer, n: Nonces, method: string, target: string, body: Uint8Array): string =>
    mac(key, ["request v1", n.challengeId, n.clientNonce, n.serverNonce, method.toUpperCase(), target, sha256Hex(body)]),
  responseProof: (key: Buffer, n: Nonces, status: number, body: Uint8Array): string =>
    mac(key, ["response v1", n.challengeId, n.clientNonce, n.serverNonce, String(status), sha256Hex(body)]),
};

export interface CompanionExchangeMessages {
  /** Thrown when the deadline passes. */
  readonly timedOut: string;
  /** Thrown when a response exceeds maxResponseBytes. */
  readonly oversized: string;
  readonly aborted: string;
}

export interface CompanionExchangeOptions {
  readonly port: number;
  readonly key: Buffer;
  readonly method: "GET" | "POST";
  /** Request target exactly as sent, including any query string. */
  readonly path: string;
  /** JSON body bytes for POST. */
  readonly body?: Buffer;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly messages: CompanionExchangeMessages;
}

export interface CompanionExchangeResult {
  readonly status: number;
  /** Authenticated: the companion signed exactly these bytes with this status. */
  readonly body: Buffer;
}

interface RawResponse { readonly status: number; readonly proof: string | undefined; readonly body: Buffer }

function rawExchange(
  options: CompanionExchangeOptions,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string | number>,
  body: Buffer | undefined,
  deadlineAt: number,
  maxResponseBytes: number,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) { reject(new Error(options.messages.timedOut)); return; }
    const outgoing = httpRequest({ host: "127.0.0.1", port: options.port, path, method, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.once("error", reject);
      response.once("aborted", () => reject(new Error(options.messages.aborted)));
      response.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.byteLength;
        if (total > maxResponseBytes) response.destroy(new Error(options.messages.oversized));
        else chunks.push(buffer);
      });
      response.once("end", () => {
        const proof = response.headers[RESPONSE_PROOF_HEADER];
        resolve({ status: response.statusCode ?? 0, proof: typeof proof === "string" ? proof : undefined,
          body: Buffer.concat(chunks, total) });
      });
    });
    const timer = setTimeout(() => outgoing.destroy(new Error(options.messages.timedOut)), remaining);
    outgoing.once("close", () => clearTimeout(timer));
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

let lastReportedFailure = "";

/**
 * One stderr line when authentication starts failing, changes its reason or
 * recovers. Callers treat any companion error as "unavailable", so without this
 * line an outdated plugin or a foreign program on the port would be invisible.
 * The line carries the failure kind and a fixed message: no token, proof, nonce
 * or request content.
 */
function reportAuthState(failure: DshCompanionAuthFailure | "ok", message: string): void {
  if (failure === lastReportedFailure || (failure === "ok" && lastReportedFailure === "")) return;
  lastReportedFailure = failure === "ok" ? "" : failure;
  try {
    process.stderr.write(`${JSON.stringify({ event: "vibecoding.dsh.auth", state: failure, message })}\n`);
  } catch { /* diagnostics only */ }
}

/**
 * One authenticated request. Both round trips share the deadline. Rejects with
 * DshCompanionAuthError when either side of the mutual check fails; the caller's
 * request is not sent unless the server has proved knowledge of the token.
 */
export async function authenticatedCompanionExchange(options: CompanionExchangeOptions): Promise<CompanionExchangeResult> {
  try {
    const result = await exchange(options);
    reportAuthState("ok", "DSH Companion authentication recovered");
    return result;
  } catch (error) {
    if (error instanceof DshCompanionAuthError) reportAuthState(error.failure, error.message);
    throw error;
  }
}

class UnsignedRefusal extends DshCompanionAuthError {}

async function exchange(options: CompanionExchangeOptions): Promise<CompanionExchangeResult> {
  if (/[\r\n]/u.test(options.path) || !options.path.startsWith("/")) throw new Error("Invalid DSH Companion request target");
  const deadlineAt = Date.now() + options.timeoutMs;
  try {
    return await attempt(options, deadlineAt);
  } catch (error) {
    // Safe to repeat: an unsigned 401 is sent before the companion looks at the
    // request, and commands and approval answers are idempotent by their ids.
    if (!(error instanceof UnsignedRefusal)) throw error;
    return await attempt(options, deadlineAt);
  }
}

async function attempt(options: CompanionExchangeOptions, deadlineAt: number): Promise<CompanionExchangeResult> {
  const clientNonce = randomBytes(32).toString("base64url");
  const hello = Buffer.from(JSON.stringify({ protocolVersion: "2", clientNonce }), "utf8");
  const challenge = await rawExchange(options, "POST", CHALLENGE_PATH,
    { "content-type": "application/json; charset=utf-8", "content-length": hello.byteLength }, hello, deadlineAt, 2_048);
  if (challenge.status === 404) {
    // Companion 0.1.7 and older answer NOT_FOUND here and expect a bearer token,
    // which this Bridge no longer sends. Nothing proves who sent this 404, so
    // the message names both possibilities.
    throw new DshCompanionAuthError("outdated_companion",
      `DSH Companion plugin is too old for this Bridge; upgrade it to ${DSH_COMPANION_MINIMUM_VERSION} or newer ` +
      `(or another program is answering on 127.0.0.1:${options.port})`);
  }
  if (challenge.status !== 200) {
    throw new DshCompanionAuthError("challenge_failed", `DSH Companion challenge failed (${challenge.status})`);
  }
  let offered: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(challenge.body.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    offered = parsed as Record<string, unknown>;
  } catch {
    throw new DshCompanionAuthError("challenge_failed", "DSH Companion challenge returned invalid JSON");
  }
  if (offered.protocolVersion !== "2" || offered.scheme !== SCHEME ||
      typeof offered.challengeId !== "string" || !CHALLENGE_ID.test(offered.challengeId) ||
      typeof offered.serverNonce !== "string" || !NONCE.test(offered.serverNonce) ||
      typeof offered.expiresInMs !== "number" || !Number.isSafeInteger(offered.expiresInMs) ||
      offered.expiresInMs < 1_000 || offered.expiresInMs > 60_000) {
    throw new DshCompanionAuthError("challenge_failed", "DSH Companion challenge is malformed");
  }
  const nonces: Nonces = { challengeId: offered.challengeId, clientNonce, serverNonce: offered.serverNonce };
  if (!sameProof(offered.serverProof, companionAuthMac.serverProof(options.key, nonces, offered.expiresInMs))) {
    throw new DshCompanionAuthError("server_unverified",
      `The program on 127.0.0.1:${options.port} did not prove the DSH Companion token; nothing was sent to it. ` +
      "Check that the Bridge and the companion read the same token file and that no other program uses the port");
  }

  const body = options.body ?? Buffer.alloc(0);
  const response = await rawExchange(options, options.method, options.path, {
    authorization: `${HEADER_SCHEME} challenge=${nonces.challengeId}, proof=${
      companionAuthMac.requestProof(options.key, nonces, options.method, options.path, body)}`,
    ...(options.body ? { "content-type": "application/json; charset=utf-8", "content-length": body.byteLength } : {}),
  }, options.body, deadlineAt, options.maxResponseBytes);
  if (!sameProof(response.proof, companionAuthMac.responseProof(options.key, nonces, response.status, response.body))) {
    const message = `DSH Companion did not authenticate its response (HTTP ${response.status}); the response was discarded`;
    throw response.status === 401 && response.proof === undefined
      ? new UnsignedRefusal("response_unverified", message, response.status)
      : new DshCompanionAuthError("response_unverified", message, response.status);
  }
  return { status: response.status, body: response.body };
}
