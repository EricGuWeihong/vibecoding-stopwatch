import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Pairing between the Host and the one Desktop renderer.
 *
 * The Host creates a random boot ticket per process and hands it to Desktop in
 * the structured index injection. Neither side ever sends a key: the renderer
 * names a key by a one-way id, both sides prove it with HMAC over fresh nonces,
 * and both derive the next key from the one just used. Once the renderer proves
 * the derived key, the previous one stops working.
 *
 * Proving the key is not enough on its own: a program between the two can pass
 * the handshake messages along unchanged. So both sides also derive session
 * keys from the pairing key and the two nonces, and every message after the
 * handshake is a frame with a direction, a sequence number and a MAC under
 * those keys. A relay has no pairing key, cannot compute them, and can
 * therefore neither forge nor alter nor replay nor reorder a frame.
 *
 *   keyId        = first 16 characters of HMAC(key, "renderer key-id v1")
 *   serverProof  = HMAC(key, "renderer server-proof v1" \n rendererId \n clientNonce \n serverNonce)
 *   clientProof  = HMAC(key, "renderer client-proof v1" \n rendererId \n clientNonce \n serverNonce)
 *   nextKey      = HMAC(key, "renderer next-key v1" \n clientNonce \n serverNonce)
 *   rotatedProof = HMAC(nextKey, "renderer rotated v1" \n clientNonce \n serverNonce)
 *   sessionKey   = HMAC(key, "renderer session v1" \n rendererId \n clientNonce \n serverNonce)      (32 raw bytes)
 *   hostToRendererKey = HMAC(sessionKey, "renderer host-to-renderer v1")                         (32 raw bytes)
 *   rendererToHostKey = HMAC(sessionKey, "renderer renderer-to-host v1")                         (32 raw bytes)
 *   frame        = {"v":1,"n":<sequence>,"mac":<frameMac>,"body":<JSON text of the message>}
 *   frameMac     = HMAC(directionKey, "renderer frame v1" \n direction \n n \n body)
 *
 * Pairing keys and MACs are base64url without padding; a pairing key is used as
 * its ASCII bytes. `direction` is "host-to-renderer" or "renderer-to-host". The
 * sequence starts at 1 in each direction and must increase by exactly one.
 *
 * The boot ticket is accepted only while no paired renderer is connected. That
 * lets a reloaded Desktop window pair again, and it means a copy of the ticket
 * can never displace the renderer that is working.
 *
 * "Connected" is decided by the transport: a socket counts as the paired
 * renderer once the Host has received a first valid frame on it, not when its
 * proof was accepted.
 */
export interface RendererPairingState {
  readonly version: 2
  readonly bootTicket: string
  current: string
  /** Derived for a renderer that has not yet proved it. Accepted alongside `current`. */
  pending: string | null
  /** Count of completed pairings in this Host process; never reused. */
  generation: number
}

export type FrameDirection = 'host-to-renderer' | 'renderer-to-host'

export interface RendererSessionKeys {
  readonly hostToRenderer: Buffer
  readonly rendererToHost: Buffer
}

const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const MAC_PATTERN = /^[A-Za-z0-9_-]{43}$/u
const STATE_SLOT = Symbol.for('vibecoding.dsh-companion.renderer-pairing.v2')
export const FRAME_VERSION = 1
/** Largest sequence number accepted; far beyond any real connection. */
const MAX_SEQUENCE = 2 ** 40

function mac(key: string | Buffer, fields: readonly string[]): string {
  return createHmac('sha256', key).update(fields.join('\n'), 'utf8').digest('base64url')
}

export function rendererKeyId(key: string): string {
  return mac(key, ['renderer key-id v1']).slice(0, 16)
}

export function rendererServerProof(key: string, rendererId: string, clientNonce: string, serverNonce: string): string {
  return mac(key, ['renderer server-proof v1', rendererId, clientNonce, serverNonce])
}

export function rendererClientProof(key: string, rendererId: string, clientNonce: string, serverNonce: string): string {
  return mac(key, ['renderer client-proof v1', rendererId, clientNonce, serverNonce])
}

export function rendererNextKey(key: string, clientNonce: string, serverNonce: string): string {
  return mac(key, ['renderer next-key v1', clientNonce, serverNonce])
}

export function rendererRotatedProof(nextKey: string, clientNonce: string, serverNonce: string): string {
  return mac(nextKey, ['renderer rotated v1', clientNonce, serverNonce])
}

export function rendererSessionKeys(key: string, rendererId: string, clientNonce: string, serverNonce: string): RendererSessionKeys {
  const session = createHmac('sha256', key)
    .update(['renderer session v1', rendererId, clientNonce, serverNonce].join('\n'), 'utf8').digest()
  return {
    hostToRenderer: createHmac('sha256', session).update('renderer host-to-renderer v1').digest(),
    rendererToHost: createHmac('sha256', session).update('renderer renderer-to-host v1').digest(),
  }
}

export function rendererFrameMac(directionKey: Buffer, direction: FrameDirection, sequence: number, body: string): string {
  return mac(directionKey, ['renderer frame v1', direction, String(sequence), body])
}

export function validRendererNonce(value: unknown): value is string {
  return typeof value === 'string' && NONCE_PATTERN.test(value)
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Seals outgoing messages of one direction on one connection. */
export class FrameSealer {
  readonly #key: Buffer
  readonly #direction: FrameDirection
  #sequence = 0

  constructor(key: Buffer, direction: FrameDirection) {
    this.#key = key
    this.#direction = direction
  }

  seal(message: unknown): string {
    this.#sequence += 1
    const body = JSON.stringify(message)
    return JSON.stringify({ v: FRAME_VERSION, n: this.#sequence,
      mac: rendererFrameMac(this.#key, this.#direction, this.#sequence, body), body })
  }
}

/** Opens incoming frames of one direction; any failure is final for the connection. */
export class FrameOpener {
  readonly #key: Buffer
  readonly #direction: FrameDirection
  #sequence = 0

  constructor(key: Buffer, direction: FrameDirection) {
    this.#key = key
    this.#direction = direction
  }

  /** The message inside a valid, in-order frame; null for anything else. */
  open(text: string): Record<string, unknown> | null {
    let frame: unknown
    try { frame = JSON.parse(text) } catch { return null }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return null
    const { v, n, mac: supplied, body } = frame as Record<string, unknown>
    if (v !== FRAME_VERSION || typeof n !== 'number' || !Number.isSafeInteger(n) || n > MAX_SEQUENCE ||
        n !== this.#sequence + 1 || typeof supplied !== 'string' || !MAC_PATTERN.test(supplied) ||
        typeof body !== 'string' || !same(supplied, rendererFrameMac(this.#key, this.#direction, n, body))) return null
    this.#sequence = n
    try {
      const message: unknown = JSON.parse(body)
      return message !== null && typeof message === 'object' && !Array.isArray(message)
        ? message as Record<string, unknown> : null
    } catch {
      return null
    }
  }
}

export function createRendererPairingState(): RendererPairingState {
  const bootTicket = randomBytes(32).toString('base64url')
  return { version: 2, bootTicket, current: bootTicket, pending: null, generation: 0 }
}

/**
 * One state per Host process. Desktop collects the index injection once per Host
 * start, so a plugin that is re-applied or upgraded in place must keep honouring
 * the keys the running renderer already holds, and must not reuse a generation.
 */
export function processRendererPairingState(): RendererPairingState {
  const root = globalThis as unknown as Record<symbol, unknown>
  const existing = root[STATE_SLOT] as Partial<RendererPairingState> | undefined
  if (existing !== undefined && existing !== null && existing.version === 2 &&
      typeof existing.bootTicket === 'string' && typeof existing.current === 'string' &&
      (existing.pending === null || typeof existing.pending === 'string') &&
      Number.isSafeInteger(existing.generation) && Number(existing.generation) >= 0) {
    return existing as RendererPairingState
  }
  const created = createRendererPairingState()
  root[STATE_SLOT] = created
  return created
}

export interface AcceptedPairing {
  /** The key both sides now derive; accepted next to the current one until confirmed. */
  readonly nextKey: string
  readonly session: RendererSessionKeys
  /** Unique, increasing number of this pairing within the Host process. */
  readonly generation: number
  /** The key this connection proved; restored as current if it takes the seat. */
  readonly key: string
  /** True when the boot ticket was accepted again after it had been rotated away. */
  readonly ticketReused: boolean
  /** True when the key that was proved is the boot ticket, which must never displace a paired renderer. */
  readonly viaTicket: boolean
}

export interface RendererChallenge {
  readonly serverNonce: string
  readonly serverProof: string
  /** Check the renderer's answer. Null when the proof is wrong or the key is no longer acceptable. */
  accept(clientProof: unknown): AcceptedPairing | null
}

export type ChallengeRefusal = 'UNKNOWN_KEY' | 'RENDERER_ALREADY_PAIRED'

export class RendererPairing {
  readonly #state: RendererPairingState

  constructor(state: RendererPairingState = createRendererPairingState()) {
    this.#state = state
  }

  /** The value placed in the index injection. */
  get bootTicket(): string {
    return this.#state.bootTicket
  }

  /** False once the ticket has been rotated away; it is then accepted only while no renderer is paired. */
  get bootTicketCurrent(): boolean {
    return this.#state.current === this.#state.bootTicket
  }

  get generation(): number {
    return this.#state.generation
  }

  /**
   * Start a handshake for the key the renderer named.
   * @param rendererOnline whether a paired renderer is connected right now.
   */
  challenge(keyId: unknown, rendererId: string, clientNonce: unknown, rendererOnline: () => boolean): RendererChallenge | ChallengeRefusal {
    if (typeof keyId !== 'string' || keyId.length !== 16 || !validRendererNonce(clientNonce)) return 'UNKNOWN_KEY'
    const state = this.#state
    let slot: 'pending' | 'current' | 'ticket'
    if (state.pending !== null && same(keyId, rendererKeyId(state.pending))) slot = 'pending'
    else if (state.current !== state.bootTicket && same(keyId, rendererKeyId(state.current))) slot = 'current'
    else if (same(keyId, rendererKeyId(state.bootTicket))) slot = 'ticket'
    else return 'UNKNOWN_KEY'
    // The ticket is shown to every page the Host serves an index to. It may start
    // a pairing only while nobody is paired, so a copy cannot take over a live seat.
    if (slot === 'ticket' && rendererOnline()) return 'RENDERER_ALREADY_PAIRED'
    const key = slot === 'pending' ? state.pending! : slot === 'current' ? state.current : state.bootTicket
    const serverNonce = randomBytes(32).toString('base64url')
    let settled = false
    return {
      serverNonce,
      serverProof: rendererServerProof(key, rendererId, clientNonce, serverNonce),
      accept: (clientProof) => {
        if (settled) return null
        settled = true
        if (typeof clientProof !== 'string' ||
            !same(clientProof, rendererClientProof(key, rendererId, clientNonce, serverNonce))) return null
        // Another connection may have paired or rotated since the challenge.
        let ticketReused = false
        if (slot === 'pending') {
          if (state.pending !== key) return null
        } else if (slot === 'current') {
          if (state.current !== key) return null
        } else {
          if (rendererOnline()) return null
          ticketReused = state.current !== state.bootTicket
        }
        // Using a key proves the renderer holds it: every other key is retired.
        state.current = key
        state.pending = rendererNextKey(key, clientNonce, serverNonce)
        state.generation += 1
        return {
          nextKey: state.pending,
          session: rendererSessionKeys(key, rendererId, clientNonce, serverNonce),
          generation: state.generation,
          key,
          ticketReused,
          viaTicket: slot === 'ticket',
        }
      },
    }
  }

  /**
   * The connection holding `accepted` has taken the seat. Two handshakes can both
   * be accepted before either is seated, and the later one rewrote the keys; put
   * back the ones this connection derived, so the other side cannot return with
   * its own derived key and displace the seated renderer.
   */
  seat(accepted: AcceptedPairing): void {
    this.#state.current = accepted.key
    this.#state.pending = accepted.nextKey
  }

  /** The renderer proved the derived key: make it the only accepted rotating key. */
  confirm(nextKey: string, clientNonce: string, serverNonce: string, rotatedProof: unknown): boolean {
    if (typeof rotatedProof !== 'string' || this.#state.pending !== nextKey ||
        !same(rotatedProof, rendererRotatedProof(nextKey, clientNonce, serverNonce))) return false
    this.#state.current = nextKey
    this.#state.pending = null
    return true
  }
}
