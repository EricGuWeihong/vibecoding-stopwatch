import { createHash, createHmac, randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'

/**
 * Test-side implementations of both handshakes, written from the protocol
 * description rather than imported from src, so the code under test is checked
 * against an independent peer.
 */
export function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

function mac(key: Buffer | string, fields: readonly string[]): string {
  return createHmac('sha256', key).update(fields.join('\n'), 'utf8').digest('base64url')
}

function sha256Hex(body: Uint8Array): string {
  return createHash('sha256').update(body).digest('hex')
}

export function authKey(token: string): Buffer {
  return createHmac('sha256', token).update('vibecoding-dsh-companion auth-key v1').digest()
}

export interface Challenge {
  readonly challengeId: string
  readonly clientNonce: string
  readonly serverNonce: string
  readonly serverProof: string
  readonly serverProofValid: boolean
  readonly raw: Record<string, unknown>
}

export async function requestChallenge(base: string, token: string): Promise<Challenge> {
  const clientNonce = randomBytes(32).toString('base64url')
  const response = await fetch(`${base}/v1/auth/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocolVersion: '2', clientNonce }),
  })
  if (response.status !== 200) throw new Error(`challenge failed (${response.status})`)
  const raw = await response.json() as Record<string, unknown>
  const challengeId = raw.challengeId as string
  const serverNonce = raw.serverNonce as string
  return {
    challengeId, clientNonce, serverNonce, raw,
    serverProof: raw.serverProof as string,
    serverProofValid: raw.serverProof === mac(authKey(token), ['server-hello v1', String(raw.protocolVersion), String(raw.scheme),
      challengeId, clientNonce, serverNonce, String(raw.expiresInMs)]),
  }
}

export function requestProof(token: string, challenge: Challenge, method: string, target: string, body: string): string {
  return mac(authKey(token), ['request v1', challenge.challengeId, challenge.clientNonce, challenge.serverNonce,
    method, target, sha256Hex(Buffer.from(body, 'utf8'))])
}

export interface SignedResponse {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  /** True when the server signed exactly this status and body for this challenge. */
  readonly proofValid: boolean
  json(): any
}

export interface SignedFetchOptions {
  readonly method?: 'GET' | 'POST'
  readonly body?: unknown
  readonly headers?: Record<string, string>
  /** Sign the request with a different token than the one used to check the server. */
  readonly signWith?: string
  /** Reuse an already answered challenge instead of requesting a new one. */
  readonly challenge?: Challenge
  /** Sign as if the request were this target/body, then send the real one. */
  readonly signedTarget?: string
  readonly signedBody?: string
}

export async function signedFetch(base: string, token: string, target: string, options: SignedFetchOptions = {}): Promise<SignedResponse> {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST')
  const body = options.body === undefined ? '' : typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  const challenge = options.challenge ?? await requestChallenge(base, token)
  const proof = requestProof(options.signWith ?? token, challenge, method, options.signedTarget ?? target, options.signedBody ?? body)
  const response = await fetch(`${base}${target}`, {
    method,
    headers: {
      authorization: `VibeCoding-HMAC-SHA256 challenge=${challenge.challengeId}, proof=${proof}`,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    ...(method === 'POST' ? { body } : {}),
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  const expected = mac(authKey(token), ['response v1', challenge.challengeId, challenge.clientNonce,
    challenge.serverNonce, String(response.status), sha256Hex(bytes)])
  const text = bytes.toString('utf8')
  return { status: response.status, headers: response.headers, text,
    proofValid: response.headers.get('x-vibecoding-proof') === expected, json: () => JSON.parse(text) }
}

export const rendererMac = {
  keyId: (key: string) => mac(key, ['renderer key-id v1']).slice(0, 16),
  serverProof: (key: string, rendererId: string, clientNonce: string, serverNonce: string) =>
    mac(key, ['renderer server-proof v1', rendererId, clientNonce, serverNonce]),
  clientProof: (key: string, rendererId: string, clientNonce: string, serverNonce: string) =>
    mac(key, ['renderer client-proof v1', rendererId, clientNonce, serverNonce]),
  nextKey: (key: string, clientNonce: string, serverNonce: string) =>
    mac(key, ['renderer next-key v1', clientNonce, serverNonce]),
  rotatedProof: (nextKey: string, clientNonce: string, serverNonce: string) =>
    mac(nextKey, ['renderer rotated v1', clientNonce, serverNonce]),
}

/** Frame keys and counters of one paired test connection, as the renderer side holds them. */
export class RendererTestSession {
  readonly hostToRenderer: Buffer
  readonly rendererToHost: Buffer
  sent = 0
  received = 0

  constructor(key: string, rendererId: string, clientNonce: string, serverNonce: string) {
    const session = createHmac('sha256', key).update(['renderer session v1', rendererId, clientNonce, serverNonce].join('\n'), 'utf8').digest()
    this.hostToRenderer = createHmac('sha256', session).update('renderer host-to-renderer v1').digest()
    this.rendererToHost = createHmac('sha256', session).update('renderer renderer-to-host v1').digest()
  }

  static frame(key: Buffer, direction: 'host-to-renderer' | 'renderer-to-host', sequence: number, message: unknown): string {
    const body = typeof message === 'string' ? message : JSON.stringify(message)
    return JSON.stringify({ v: 1, n: sequence, mac: mac(key, ['renderer frame v1', direction, String(sequence), body]), body })
  }

  /** Seal a message as the renderer would. */
  seal(message: unknown): string {
    this.sent += 1
    return RendererTestSession.frame(this.rendererToHost, 'renderer-to-host', this.sent, message)
  }

  /** Verify and unwrap a frame from the Host; throws on anything the renderer must reject. */
  open(text: string): Record<string, unknown> {
    const frame = JSON.parse(text) as { v?: unknown; n?: unknown; mac?: unknown; body?: unknown }
    if (frame.v !== 1 || frame.n !== this.received + 1 || typeof frame.body !== 'string' ||
        frame.mac !== mac(this.hostToRenderer, ['renderer frame v1', 'host-to-renderer', String(frame.n), frame.body])) {
      throw new Error(`Host sent an invalid frame: ${text.slice(0, 120)}`)
    }
    this.received = frame.n
    return JSON.parse(frame.body) as Record<string, unknown>
  }
}

/** The Host's half of a frame session, for tests that play the Host against the real client. */
export class HostTestSession {
  readonly keys: RendererTestSession
  sent = 0
  received = 0

  constructor(key: string, rendererId: string, clientNonce: string, serverNonce: string) {
    this.keys = new RendererTestSession(key, rendererId, clientNonce, serverNonce)
  }

  /** Seal a message as the Host would. */
  seal(message: unknown): string {
    this.sent += 1
    return RendererTestSession.frame(this.keys.hostToRenderer, 'host-to-renderer', this.sent, message)
  }

  /** Verify and unwrap a frame from the renderer; throws on anything the Host must reject. */
  open(text: string): Record<string, unknown> {
    const frame = JSON.parse(text) as { v?: unknown; n?: unknown; mac?: unknown; body?: unknown }
    if (frame.v !== 1 || frame.n !== this.received + 1 || typeof frame.body !== 'string' ||
        frame.mac !== mac(this.keys.rendererToHost, ['renderer frame v1', 'renderer-to-host', String(frame.n), frame.body])) {
      throw new Error(`renderer sent an invalid frame: ${text.slice(0, 120)}`)
    }
    this.received = frame.n
    return JSON.parse(frame.body) as Record<string, unknown>
  }
}

const sessions = new WeakMap<WebSocket, RendererTestSession>()

/** The frame session of a socket returned by pairRenderer. */
export function sessionOf(socket: WebSocket): RendererTestSession {
  const session = sessions.get(socket)
  if (session === undefined) throw new Error('socket is not paired')
  return session
}

/** Decode one incoming WebSocket message: a frame once the socket is paired, plain JSON before. */
export function decodeMessage(socket: WebSocket, data: { toString(): string }): Record<string, unknown> {
  const session = sessions.get(socket)
  return session === undefined ? JSON.parse(data.toString()) as Record<string, unknown> : session.open(data.toString())
}

export function nextJson(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('message', onMessage)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onMessage = (data: { toString(): string }) => {
      cleanup()
      try { resolve(decodeMessage(socket, data)) }
      catch (error) { reject(error) }
    }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('socket closed before the next message')) }
    socket.on('message', onMessage)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

export interface PairedRenderer {
  readonly socket: WebSocket
  readonly rendererId: string
  readonly generation: number
  /** The key both sides derived; the one to present on the next connection. */
  readonly nextKey: string
  readonly serverProofValid: boolean
  /** Whether the Host acknowledged the rotation (only when `confirm` was requested). */
  readonly confirmed: boolean
  readonly session: RendererTestSession
  readonly clientNonce: string
  readonly serverNonce: string
}

export interface PairOptions {
  readonly rendererId?: string
  readonly origin?: string
  /** Send the `rotated` proof and wait for `rotation.confirmed`. Default true. */
  readonly confirm?: boolean
}

export function openRendererSocket(port: number, origin = 'dsh-app://app', protocols: string[] = ['vibecoding-v3']): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}/v1/renderer`, protocols, { origin })
}

export function opened(socket: WebSocket): Promise<boolean> {
  return new Promise((resolve) => {
    socket.once('open', () => resolve(true))
    socket.once('error', () => resolve(false))
  })
}

/**
 * Run the whole renderer pairing handshake with `key` and return the open
 * socket. From then on `socket.send(JSON.stringify(message))` seals the message
 * as a frame, and nextJson / decodeMessage verify and unwrap the Host's frames.
 * Use `socket.sendRaw` to put arbitrary bytes on the wire.
 */
export async function pairRenderer(port: number, key: string, options: PairOptions = {}): Promise<PairedRenderer> {
  const rendererId = options.rendererId ?? 'renderer-1'
  const socket = openRendererSocket(port, options.origin)
  if (!await opened(socket)) throw new Error('renderer socket was refused')
  const clientNonce = randomBytes(32).toString('base64url')
  socket.send(JSON.stringify({ type: 'hello', protocolVersion: '2', rendererId, keyId: rendererMac.keyId(key), clientNonce }))
  const challenge = await nextJson(socket)
  if (challenge.type !== 'challenge') {
    socket.terminate()
    throw new Error(`pairing rejected: ${String(challenge.code ?? challenge.type)}`)
  }
  const serverNonce = challenge.serverNonce as string
  const serverProofValid = challenge.serverProof === rendererMac.serverProof(key, rendererId, clientNonce, serverNonce)
  socket.send(JSON.stringify({ type: 'auth', protocolVersion: '2', rendererId,
    proof: rendererMac.clientProof(key, rendererId, clientNonce, serverNonce) }))
  const session = new RendererTestSession(key, rendererId, clientNonce, serverNonce)
  sessions.set(socket, session)
  const sendRaw = socket.send.bind(socket) as (data: string) => void
  ;(socket as WebSocket & { sendRaw: (data: string) => void }).sendRaw = sendRaw
  socket.send = ((data: string) => { sendRaw(session.seal(data)) }) as typeof socket.send
  const ready = await nextJson(socket)
  if (ready.type !== 'ready') {
    socket.terminate()
    throw new Error(`unexpected ${String(ready.type)} instead of ready`)
  }
  const nextKey = rendererMac.nextKey(key, clientNonce, serverNonce)
  let confirmed = false
  if (options.confirm !== false) {
    socket.send(JSON.stringify({ type: 'rotated', protocolVersion: '2', rendererId,
      proof: rendererMac.rotatedProof(nextKey, clientNonce, serverNonce) }))
    confirmed = (await nextJson(socket)).type === 'rotation.confirmed'
  }
  return { socket, rendererId, generation: ready.generation as number, nextKey, serverProofValid, confirmed,
    session, clientNonce, serverNonce }
}
