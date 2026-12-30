import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import { assertHighEntropyToken } from './token.js'

/**
 * Mutual challenge-response authentication for the loopback Bridge endpoint.
 * The shared token is only ever used as an HMAC key; it is never sent.
 *
 *   key           = HMAC-SHA256(token, "vibecoding-dsh-companion auth-key v1")
 *   serverProof   = HMAC(key, "server-hello v1" \n protocolVersion \n scheme \n challengeId \n clientNonce \n serverNonce \n expiresInMs)
 *   requestProof  = HMAC(key, "request v1" \n challengeId \n clientNonce \n serverNonce \n METHOD \n target \n sha256hex(body))
 *   responseProof = HMAC(key, "response v1" \n challengeId \n clientNonce \n serverNonce \n status \n sha256hex(body))
 *
 * Every value is base64url without padding. A challenge authorizes one request
 * and expires after CHALLENGE_TTL_MS.
 */
export const AUTH_SCHEME = 'hmac-sha256-v1' as const
export const AUTH_HEADER_SCHEME = 'VibeCoding-HMAC-SHA256' as const
export const RESPONSE_PROOF_HEADER = 'x-vibecoding-proof' as const
export const CHALLENGE_TTL_MS = 10_000
export const MAX_OUTSTANDING_CHALLENGES = 128
/** Unused challenges one TCP connection may hold; asking for more drops that connection's oldest. */
export const MAX_CHALLENGES_PER_CONNECTION = 2
/** The protocol version covered by the server proof. */
const AUTH_PROTOCOL_VERSION = '2'

const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const CHALLENGE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/u

export interface IssuedChallenge {
  readonly scheme: typeof AUTH_SCHEME
  readonly challengeId: string
  readonly serverNonce: string
  readonly expiresInMs: number
  readonly serverProof: string
}

/** A consumed challenge; the only handle that can sign the matching response. */
export interface AuthenticatedExchange {
  readonly challengeId: string
  readonly clientNonce: string
  readonly serverNonce: string
}

interface StoredChallenge extends AuthenticatedExchange {
  readonly expiresAt: number
}

export function deriveAuthKey(token: string): Buffer {
  return createHmac('sha256', token).update('vibecoding-dsh-companion auth-key v1').digest()
}

function mac(key: Buffer, fields: readonly string[]): string {
  return createHmac('sha256', key).update(fields.join('\n'), 'utf8').digest('base64url')
}

export function sha256Hex(body: Uint8Array): string {
  return createHash('sha256').update(body).digest('hex')
}

/**
 * Covers every field of the challenge response a client acts on, so none of
 * them (the scheme, the version, the lifetime) can be changed on the way.
 */
export function serverProof(key: Buffer, exchange: AuthenticatedExchange, expiresInMs: number = CHALLENGE_TTL_MS): string {
  return mac(key, ['server-hello v1', AUTH_PROTOCOL_VERSION, AUTH_SCHEME, exchange.challengeId, exchange.clientNonce,
    exchange.serverNonce, String(expiresInMs)])
}

export function requestProof(key: Buffer, exchange: AuthenticatedExchange, method: string, target: string, body: Uint8Array): string {
  return mac(key, ['request v1', exchange.challengeId, exchange.clientNonce, exchange.serverNonce,
    method.toUpperCase(), target, sha256Hex(body)])
}

export function responseProof(key: Buffer, exchange: AuthenticatedExchange, status: number, body: Uint8Array): string {
  return mac(key, ['response v1', exchange.challengeId, exchange.clientNonce, exchange.serverNonce,
    String(status), sha256Hex(body)])
}

function sameProof(supplied: string, expected: string): boolean {
  const left = Buffer.from(supplied, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

/** `VibeCoding-HMAC-SHA256 challenge=<id>, proof=<mac>` */
export function parseAuthorization(header: string | undefined): { challengeId: string; proof: string } | null {
  if (typeof header !== 'string' || header.length > 256) return null
  const match = /^VibeCoding-HMAC-SHA256 challenge=([A-Za-z0-9_-]+), proof=([A-Za-z0-9_-]+)$/u.exec(header)
  if (!match || !CHALLENGE_ID_PATTERN.test(match[1]!) || !PROOF_PATTERN.test(match[2]!)) return null
  return { challengeId: match[1]!, proof: match[2]! }
}

export class ChallengeAuthenticator {
  readonly #key: Buffer
  readonly #challenges = new Map<string, StoredChallenge>()
  readonly #byConnection = new WeakMap<object, string[]>()

  constructor(token: string) {
    assertHighEntropyToken(token)
    this.#key = deriveAuthKey(token)
  }

  /**
   * Answer an unauthenticated challenge request; null when the client nonce is malformed.
   * @param connection the TCP connection asking. One connection cannot pile up
   * unused challenges: beyond MAX_CHALLENGES_PER_CONNECTION its own oldest is dropped.
   */
  issue(clientNonce: unknown, now = Date.now(), connection?: object): IssuedChallenge | null {
    if (typeof clientNonce !== 'string' || !NONCE_PATTERN.test(clientNonce)) return null
    for (const [id, challenge] of this.#challenges) {
      if (challenge.expiresAt <= now) this.#challenges.delete(id)
    }
    const own = connection === undefined ? undefined : (this.#byConnection.get(connection) ?? [])
    if (own !== undefined) {
      while (own.length >= MAX_CHALLENGES_PER_CONNECTION) this.#challenges.delete(own.shift()!)
    }
    // Oldest first. Many connections can still push a pending challenge out before
    // it is used; the caller then gets an unsigned 401 and asks again.
    while (this.#challenges.size >= MAX_OUTSTANDING_CHALLENGES) {
      this.#challenges.delete(this.#challenges.keys().next().value!)
    }
    const stored: StoredChallenge = {
      challengeId: randomBytes(16).toString('base64url'),
      clientNonce,
      serverNonce: randomBytes(32).toString('base64url'),
      expiresAt: now + CHALLENGE_TTL_MS,
    }
    this.#challenges.set(stored.challengeId, stored)
    if (own !== undefined) {
      own.push(stored.challengeId)
      this.#byConnection.set(connection!, own)
    }
    return {
      scheme: AUTH_SCHEME,
      challengeId: stored.challengeId,
      serverNonce: stored.serverNonce,
      expiresInMs: CHALLENGE_TTL_MS,
      serverProof: serverProof(this.#key, stored),
    }
  }

  /**
   * Check one request. The challenge is removed before the proof is compared,
   * so it can never be presented twice, whether or not this attempt succeeds.
   */
  verify(header: string | undefined, method: string, target: string, body: Uint8Array, now = Date.now()): AuthenticatedExchange | null {
    const parsed = parseAuthorization(header)
    if (parsed === null) return null
    const stored = this.#challenges.get(parsed.challengeId)
    if (stored === undefined) return null
    this.#challenges.delete(parsed.challengeId)
    if (stored.expiresAt <= now) return null
    if (!sameProof(parsed.proof, requestProof(this.#key, stored, method, target, body))) return null
    return { challengeId: stored.challengeId, clientNonce: stored.clientNonce, serverNonce: stored.serverNonce }
  }

  signResponse(exchange: AuthenticatedExchange, status: number, body: Uint8Array): string {
    return responseProof(this.#key, exchange, status, body)
  }

  get outstanding(): number {
    return this.#challenges.size
  }
}
