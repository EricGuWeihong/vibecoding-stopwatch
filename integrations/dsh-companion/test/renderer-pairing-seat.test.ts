import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  RendererPairing,
  rendererClientProof,
  rendererKeyId,
  type AcceptedPairing,
  type RendererChallenge,
} from '../src/renderer-pairing.js'

function handshake(pairing: RendererPairing, key: string, rendererId: string, online = false): AcceptedPairing | string | null {
  const clientNonce = randomBytes(32).toString('base64url')
  const started = pairing.challenge(rendererKeyId(key), rendererId, clientNonce, () => online)
  if (typeof started === 'string') return started
  const challenge = started as RendererChallenge
  return challenge.accept(rendererClientProof(key, rendererId, clientNonce, challenge.serverNonce))
}

describe('renderer seat', () => {
  it('two ticket handshakes accepted before either is seated cannot displace the one that takes the seat', () => {
    const pairing = new RendererPairing()
    const ticket = pairing.bootTicket
    const a = handshake(pairing, ticket, 'renderer-a') as AcceptedPairing
    const b = handshake(pairing, ticket, 'renderer-b') as AcceptedPairing
    expect(a).toBeTruthy()
    expect(b).toBeTruthy()
    // A shows the first valid frame and takes the seat.
    pairing.seat(a)
    // B returns with the key it derived: no longer acceptable.
    expect(handshake(pairing, b.nextKey, 'renderer-b', true)).toBe('UNKNOWN_KEY')
    // The seated renderer's own derived key still works.
    expect(handshake(pairing, a.nextKey, 'renderer-a', true)).toBeTruthy()
  })
})
