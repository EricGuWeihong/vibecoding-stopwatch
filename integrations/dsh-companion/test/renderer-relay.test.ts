import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { PROTOCOL_VERSION, type CompanionCommand } from '../src/protocol.js'
import {
  createRendererPairingState,
  FrameOpener,
  FrameSealer,
  processRendererPairingState,
  RendererPairing,
  rendererClientProof,
  rendererFrameMac,
  rendererKeyId,
  rendererNextKey,
  rendererRotatedProof,
  rendererServerProof,
  rendererSessionKeys,
} from '../src/renderer-pairing.js'
import { createCompanionServer } from '../src/server.js'
import { HEARTBEAT_INTERVAL_MS, RendererRelayTransport, RENDERER_SOCKET_PATH } from '../src/transport.js'
import {
  decodeMessage,
  nextJson,
  opened,
  openRendererSocket,
  pairRenderer,
  randomToken,
  rendererMac,
  RendererTestSession,
  signedFetch,
} from './fixtures/auth-client.js'

const TOKEN = randomToken()
const SESSION_ID = '5e551011-0000-4000-8000-000000000001'
const closeActions: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await Promise.all(closeActions.splice(0).map((close) => close()))
})

async function relay(pairing?: RendererPairing): Promise<{ transport: RendererRelayTransport; port: number; ticket: string; logs: string[] }> {
  const server = createServer()
  const logs: string[] = []
  const transport = new RendererRelayTransport({ log: (message) => logs.push(message), ...(pairing ? { pairing } : {}) })
  const detach = transport.attach(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')
  closeActions.push(async () => {
    detach()
    transport.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { transport, port: address.port, ticket: transport.pairing.bootTicket, logs }
}

async function connectedRelay(): Promise<{ transport: RendererRelayTransport; socket: WebSocket }> {
  const { transport, port, ticket } = await relay()
  const { socket } = await pairRenderer(port, ticket)
  closeActions.push(() => { socket.terminate() })
  return { transport, socket }
}

function command(): CompanionCommand {
  return {
    protocolVersion: PROTOCOL_VERSION,
    commandId: 'command-1',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    sessionId: SESSION_ID,
    operation: 'draft',
    text: '测试 DSH。',
  }
}

function closed(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => socket.once('close', (code) => resolve(code)))
}

describe('renderer websocket relay', () => {
  it('accepts bounded official live metadata, invalidates malformed snapshots and clears disconnects', async () => {
    const { transport, socket } = await connectedRelay()
    const snapshot = { type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      sampledAt: new Date().toISOString(), ready: true, sessions: [{ sessionId: SESSION_ID,
        title: '官方对话', cwd: 'C:/work', updatedAt: new Date().toISOString(), execution: 'idle' }] }
    socket.send(JSON.stringify(snapshot))
    await expect.poll(() => transport.sessionSnapshot?.sessions.length).toBe(1)
    socket.send(JSON.stringify({ ...snapshot, sessions: [snapshot.sessions[0], snapshot.sessions[0]] }))
    await expect.poll(() => transport.sessionSnapshot).toBeNull()
    socket.send(JSON.stringify(snapshot))
    await expect.poll(() => transport.sessionSnapshot?.sessions.length).toBe(1)
    socket.close()
    await expect.poll(() => transport.sessionSnapshot).toBeNull()
  })

  it('forwards a known waiting state and drops only an unknown one', async () => {
    const { transport, socket } = await connectedRelay()
    const row = (sessionId: string, waiting?: unknown) => ({ sessionId, title: 't', cwd: 'C:/work',
      updatedAt: new Date().toISOString(), execution: 'idle', ...(waiting === undefined ? {} : { waiting }) })
    const ids = ['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff',
      '0b5a5c3e-1f2d-4c3b-8a9e-0123456789ab', '1b5a5c3e-1f2d-4c3b-8a9e-0123456789ab',
      '2b5a5c3e-1f2d-4c3b-8a9e-0123456789ab', '3b5a5c3e-1f2d-4c3b-8a9e-0123456789ab',
      '4b5a5c3e-1f2d-4c3b-8a9e-0123456789ab', '5b5a5c3e-1f2d-4c3b-8a9e-0123456789ab']
    const waiting = ['approval', 'question', 'plan-review', 'input', 'reply', 'sleeping', 42, undefined]
    socket.send(JSON.stringify({ type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      sampledAt: new Date().toISOString(), ready: true, sessions: ids.map((id, index) => row(id, waiting[index])) }))
    await expect.poll(() => transport.sessionSnapshot?.sessions.length).toBe(8)
    const sessions = transport.sessionSnapshot!.sessions
    expect(sessions.map(session => session.waiting)).toEqual(['approval', 'question', 'plan-review', 'input', 'reply',
      undefined, undefined, undefined])
    expect(Object.keys(sessions[5]!)).not.toContain('waiting')
  })

  it('keeps the renderer capability report apart from the session snapshot', async () => {
    const { transport, socket } = await connectedRelay()
    const report = (capabilities: unknown) => socket.send(JSON.stringify({ type: 'capabilities',
      protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1', capabilities }))
    report({ composer: 'ok', approvals: 'unobserved' })
    await expect.poll(() => transport.capabilities).toEqual({ composer: 'ok', approvals: 'unobserved' })
    report({ composer: 'broken', approvals: 'ok' })
    socket.send(JSON.stringify({ type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      sampledAt: new Date().toISOString(), ready: true, sessions: [] }))
    await expect.poll(() => transport.sessionSnapshot?.ready).toBe(true)
    expect(transport.capabilities).toEqual({ composer: 'ok', approvals: 'unobserved' })
    report({ composer: 'ok', approvals: 'ok', questions: 'missing' })
    await expect.poll(() => transport.capabilities).toEqual({ composer: 'ok', approvals: 'ok', questions: 'missing' })
    report({ composer: 'ok', approvals: 'ok', questions: 'bogus' })
    await expect.poll(() => transport.capabilities).toEqual({ composer: 'ok', approvals: 'ok' })
    socket.close()
    await expect.poll(() => transport.capabilities).toBeNull()
  })

  it('requests a fresh snapshot on demand and coalesces concurrent refreshes', async () => {
    const { transport, socket } = await connectedRelay()
    const first = transport.refreshSessionSnapshot()
    const second = transport.refreshSessionSnapshot()
    const request = await nextJson(socket)
    expect(request).toMatchObject({
      type: 'snapshot.request', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
    })
    socket.send(JSON.stringify({
      type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      requestId: request.requestId, sampledAt: new Date().toISOString(), ready: true,
      sessions: [{ sessionId: SESSION_ID, title: '按需刷新', cwd: 'C:/work',
        updatedAt: new Date().toISOString(), execution: 'idle' }],
    }))
    const [left, right] = await Promise.all([first, second])
    expect(left?.sessions[0]?.title).toBe('按需刷新')
    expect(right).toBe(left)
    expect(transport.snapshotStatus.fresh).toBe(true)
  })

  it('fails an on-demand refresh quickly with a bounded projection stage', async () => {
    const { transport, socket } = await connectedRelay()
    const pending = transport.refreshSessionSnapshot()
    const request = await nextJson(socket)
    socket.send(JSON.stringify({
      type: 'snapshot.error', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      requestId: request.requestId, code: 'SNAPSHOT_PROJECTION_FAILED', stage: 'statuses',
    }))
    expect(await pending).toBeNull()
    expect(transport.snapshotStatus).toMatchObject({ fresh: false, errorStage: 'statuses' })
  })

  it('recycles an application-stale renderer connection after a snapshot timeout', async () => {
    const { transport, socket } = await connectedRelay()
    const pending = transport.refreshSessionSnapshot(100)
    await nextJson(socket)
    expect(await pending).toBeNull()
    await expect.poll(() => transport.rendererConnected).toBe(false)
  })

  it('rejects legacy HTTP origins, shell documents and the retired token-in-handshake protocol', async () => {
    const { transport, port, ticket } = await relay()
    for (const [origin, protocols] of [
      ['http://127.0.0.1:43120', ['vibecoding-v3']],
      ['dsh-app://shell', ['vibecoding-v3']],
      // 0.1.7 put the credential in the subprotocol list; that handshake no longer exists.
      ['dsh-app://app', ['vibecoding-v1', ticket]],
      ['dsh-app://app', [ticket]],
      // The unauthenticated-after-handshake draft of this protocol is not spoken either.
      ['dsh-app://app', ['vibecoding-v2']],
    ] as const) {
      const socket = openRendererSocket(port, origin, [...protocols])
      closeActions.push(() => { socket.terminate() })
      expect(await opened(socket)).toBe(false)
    }
    expect(transport.rendererConnected).toBe(false)
  })

  it('does not serve historical metadata through the authenticated sessions endpoint', async () => {
    const transport = new RendererRelayTransport()
    const server = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16384,
      maxDraftChars: 8192, replayTtlMs: 60000, maxReplayEntries: 16, transport })
    const address = await server.listen()
    closeActions.push(() => server.close())
    const response = await signedFetch(`http://127.0.0.1:${address.port}`, TOKEN, '/v1/sessions')
    expect(response.status).toBe(503)
    expect(response.json()).toMatchObject({ error: { code: 'SNAPSHOT_UNAVAILABLE' } })
  })

  it('serves sessions by requesting a fresh renderer snapshot', async () => {
    const transport = new RendererRelayTransport()
    const server = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16384,
      maxDraftChars: 8192, replayTtlMs: 60000, maxReplayEntries: 16, transport })
    const address = await server.listen()
    closeActions.push(() => server.close())
    const { socket } = await pairRenderer(address.port, transport.pairing.bootTicket, { rendererId: 'renderer-sessions' })
    const responsePromise = signedFetch(`http://127.0.0.1:${address.port}`, TOKEN, '/v1/sessions')
    const request = await nextJson(socket)
    socket.send(JSON.stringify({
      type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-sessions',
      requestId: request.requestId, sampledAt: new Date().toISOString(), ready: true,
      sessions: [{ sessionId: SESSION_ID, title: '新鲜任务', cwd: 'C:/work',
        updatedAt: new Date().toISOString(), execution: 'running' }],
    }))
    const response = await responsePromise
    expect(response.status).toBe(200)
    expect(response.proofValid).toBe(true)
    expect(response.json()).toMatchObject({ ready: true,
      sessions: [{ sessionId: SESSION_ID, title: '新鲜任务' }] })
    socket.close()
  })

  it('fails closed when no authenticated renderer is connected', async () => {
    const transport = new RendererRelayTransport()
    closeActions.push(() => transport.close())
    expect(await transport.executeExact(command())).toMatchObject({
      status: 'unavailable', code: 'RENDERER_UNAVAILABLE',
    })
  })

  it('delivers one command and returns the renderer completion', async () => {
    const { transport, socket } = await connectedRelay()
    const resultPromise = transport.executeExact(command())
    const delivered = await nextJson(socket)
    const deliveredCommand = delivered.command as CompanionCommand
    expect(delivered.type).toBe('command')
    expect(deliveredCommand.sessionId).toBe(SESSION_ID)
    expect(deliveredCommand.text).toBe('测试 DSH。')

    socket.send(JSON.stringify({
      type: 'completion',
      protocolVersion: PROTOCOL_VERSION,
      rendererId: 'renderer-1',
      commandId: deliveredCommand.commandId,
      result: { status: 'applied', actualActiveSessionId: SESSION_ID },
    }))
    expect(await resultPromise).toEqual({ status: 'applied', actualActiveSessionId: SESSION_ID })
  })

  it('cancels an in-flight renderer command when the Bridge request closes', async () => {
    const { transport, socket } = await connectedRelay()
    const cancellation = new AbortController()
    const resultPromise = transport.executeExact(command(), cancellation.signal)
    expect((await nextJson(socket)).type).toBe('command')
    cancellation.abort()
    expect((await nextJson(socket)).type).toBe('cancel')
    expect(await resultPromise).toMatchObject({ status: 'unavailable', code: 'COMMAND_CANCELLED' })
  })

  it('carries an authenticated Bridge request through the renderer and returns exact confirmation', async () => {
    const transport = new RendererRelayTransport()
    const server = createCompanionServer({
      port: 0,
      token: TOKEN,
      maxRequestBytes: 16_384,
      maxDraftChars: 8_192,
      replayTtlMs: 60_000,
      maxReplayEntries: 16,
      transport,
    })
    const address = await server.listen()
    closeActions.push(() => server.close())
    const { socket } = await pairRenderer(address.port, transport.pairing.bootTicket, { rendererId: 'renderer-e2e' })
    const rendererCommand = nextJson(socket)
    const bridgeResponse = signedFetch(`http://127.0.0.1:${address.port}`, TOKEN, '/v1/command', { body: command() })
    const delivered = await rendererCommand
    const deliveredCommand = delivered.command as CompanionCommand
    socket.send(JSON.stringify({
      type: 'completion',
      protocolVersion: PROTOCOL_VERSION,
      rendererId: 'renderer-e2e',
      commandId: deliveredCommand.commandId,
      result: { status: 'applied', actualActiveSessionId: deliveredCommand.sessionId },
    }))

    const response = await bridgeResponse
    expect(response.status).toBe(200)
    expect(response.json()).toMatchObject({
      commandId: deliveredCommand.commandId,
      status: 'ok',
      actual: { activeSessionId: SESSION_ID },
    })
    socket.close()
  })
})

describe('renderer pairing', () => {
  it('proves the pairing key in both directions without sending it', async () => {
    const { port, ticket, transport } = await relay()
    const socket = openRendererSocket(port)
    closeActions.push(() => { socket.terminate() })
    const wire: string[] = []
    socket.on('message', (data) => wire.push(data.toString()))
    const originalSend = socket.send.bind(socket)
    socket.send = ((data: string, ...rest: unknown[]) => { wire.push(data); return (originalSend as any)(data, ...rest) }) as typeof socket.send
    expect(await opened(socket)).toBe(true)
    // Opening the socket is not pairing: nothing is connected yet.
    expect(transport.rendererConnected).toBe(false)
    const clientNonce = randomToken()
    socket.send(JSON.stringify({ type: 'hello', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      keyId: rendererMac.keyId(ticket), clientNonce }))
    const challenge = await nextJson(socket)
    expect(challenge).toMatchObject({ type: 'challenge', rendererId: 'renderer-1' })
    const serverNonce = challenge.serverNonce as string
    expect(challenge.serverProof).toBe(rendererMac.serverProof(ticket, 'renderer-1', clientNonce, serverNonce))
    expect(transport.rendererConnected).toBe(false)
    const firstFrame = new Promise<string>((resolve) => socket.once('message', (data) => resolve(data.toString())))
    socket.send(JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      proof: rendererMac.clientProof(ticket, 'renderer-1', clientNonce, serverNonce) }))
    // "ready" is already a frame under the session keys: sequence 1, host to renderer.
    const session = new RendererTestSession(ticket, 'renderer-1', clientNonce, serverNonce)
    const frame = JSON.parse(await firstFrame)
    expect(Object.keys(frame).sort()).toEqual(['body', 'mac', 'n', 'v'])
    expect(frame).toMatchObject({ v: 1, n: 1 })
    expect(session.open(JSON.stringify(frame))).toMatchObject({ type: 'ready', rendererId: 'renderer-1', generation: 1 })
    // Still not the connected renderer: the Host waits for a frame from this side first.
    expect(transport.rendererConnected).toBe(false)
    socket.send(session.seal({ type: 'capabilities', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      capabilities: { composer: 'ok', approvals: 'unobserved' } }))
    await expect.poll(() => transport.rendererConnected).toBe(true)
    const derived = rendererMac.nextKey(ticket, clientNonce, serverNonce)
    const all = wire.join('\n')
    for (const secret of [ticket, derived, session.hostToRenderer.toString('base64url'), session.rendererToHost.toString('base64url')]) {
      expect(all).not.toContain(secret)
    }
  })

  it('accepts the boot ticket only while no renderer is paired', async () => {
    const { port, ticket, transport, logs } = await relay()
    const first = await pairRenderer(port, ticket)
    closeActions.push(() => { first.socket.terminate() })
    expect(first.serverProofValid).toBe(true)
    expect(first.confirmed).toBe(true)
    expect(transport.pairing.bootTicketCurrent).toBe(false)
    // A copy of the injected value cannot take the seat of the renderer that is working.
    await expect(pairRenderer(port, ticket, { rendererId: 'copycat' })).rejects.toThrow(/RENDERER_ALREADY_PAIRED/u)
    expect(transport.rendererConnected).toBe(true)
    expect(first.socket.readyState).toBe(WebSocket.OPEN)
    expect(logs.join('\n')).toMatch(/rejected a renderer pairing attempt \(the boot ticket was presented while a renderer is paired\)/u)
    expect(logs.join('\n')).not.toContain(ticket)
    // The legitimate renderer reconnects with the key it derived, and rotates again.
    first.socket.close()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    const second = await pairRenderer(port, first.nextKey)
    closeActions.push(() => { second.socket.terminate() })
    expect(second.generation).toBe(2)
    // A rotated-away key is dead whether or not a renderer is connected.
    await expect(pairRenderer(port, first.nextKey, { rendererId: 'replay' })).rejects.toThrow(/UNKNOWN_KEY/u)
    second.socket.close()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    await expect(pairRenderer(port, first.nextKey, { rendererId: 'replay' })).rejects.toThrow(/UNKNOWN_KEY/u)
    const third = await pairRenderer(port, second.nextKey)
    closeActions.push(() => { third.socket.terminate() })
    expect(third.generation).toBe(3)
  })

  it('lets a reloaded window pair again with the boot ticket, logs it and retires the keys of the old page', async () => {
    const { port, ticket, transport, logs } = await relay()
    const before = await pairRenderer(port, ticket)
    expect(before.confirmed).toBe(true)
    // The window reloads: its socket closes and its rotated key is gone with the page.
    before.socket.terminate()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    logs.length = 0
    const reloaded = await pairRenderer(port, ticket, { rendererId: 'renderer-after-reload' })
    closeActions.push(() => { reloaded.socket.terminate() })
    expect(reloaded.confirmed).toBe(true)
    expect(reloaded.generation).toBe(2)
    expect(logs.some((line) => /boot ticket was accepted again because no paired renderer was connected \(generation 2\)/u.test(line))).toBe(true)
    // The first pairing rotates at once: the ticket is not the current key afterwards,
    // a second copy is refused, and the key of the old page opens nothing.
    expect(transport.pairing.bootTicketCurrent).toBe(false)
    await expect(pairRenderer(port, ticket, { rendererId: 'copycat' })).rejects.toThrow(/RENDERER_ALREADY_PAIRED/u)
    await expect(pairRenderer(port, before.nextKey, { rendererId: 'old-page' })).rejects.toThrow(/UNKNOWN_KEY/u)
    expect(transport.rendererConnected).toBe(true)
    // The very first use of the ticket is not a "reuse" and is not logged as one.
    const fresh = await relay()
    const initial = await pairRenderer(fresh.port, fresh.ticket)
    closeActions.push(() => { initial.socket.terminate() })
    expect(fresh.logs.some((line) => /accepted again/u.test(line))).toBe(false)
  })

  it('keeps the previous key until the renderer proves the derived one', async () => {
    const { port, ticket, transport } = await relay()
    // The connection drops before the rotation is confirmed.
    const interrupted = await pairRenderer(port, ticket, { confirm: false })
    interrupted.socket.terminate()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    expect(transport.pairing.bootTicketCurrent).toBe(true)
    // Case 1: the renderer never stored the derived key and comes back with the old one.
    const retried = await pairRenderer(port, ticket, { confirm: false })
    retried.socket.terminate()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    // The key derived on the abandoned first attempt was replaced by the retry's.
    await expect(pairRenderer(port, interrupted.nextKey)).rejects.toThrow(/UNKNOWN_KEY/u)
    // Case 2: the renderer did store the derived key; using it retires its predecessor.
    const resumed = await pairRenderer(port, retried.nextKey)
    closeActions.push(() => { resumed.socket.terminate() })
    expect(resumed.confirmed).toBe(true)
    expect(transport.pairing.bootTicketCurrent).toBe(false)
    await expect(pairRenderer(port, ticket)).rejects.toThrow(/RENDERER_ALREADY_PAIRED/u)
  })

  it('rejects a wrong proof, a second answer and messages sent before pairing', async () => {
    const { port, ticket, transport, logs } = await relay()
    const start = async () => {
      const socket = openRendererSocket(port)
      closeActions.push(() => { socket.terminate() })
      expect(await opened(socket)).toBe(true)
      return socket
    }
    const hello = (socket: WebSocket, clientNonce: string) => socket.send(JSON.stringify({ type: 'hello',
      protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1', keyId: rendererMac.keyId(ticket), clientNonce }))

    // Knows the key id (it is not secret) but not the key.
    const guesser = await start()
    const guesserNonce = randomToken()
    hello(guesser, guesserNonce)
    const challenge = await nextJson(guesser)
    const guesserClosed = closed(guesser)
    guesser.send(JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      proof: rendererMac.clientProof(randomToken(), 'renderer-1', guesserNonce, challenge.serverNonce as string) }))
    expect(await guesserClosed).toBe(4003)
    expect(logs.join('\n')).toMatch(/invalid proof/u)

    // Session data offered before pairing closes the socket and is never used.
    const eager = await start()
    const eagerClosed = closed(eager)
    eager.send(JSON.stringify({ type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      sampledAt: new Date().toISOString(), ready: true, sessions: [] }))
    expect(await eagerClosed).toBe(4002)

    // The server proof for one nonce pair is useless as a client proof.
    const reflector = await start()
    const reflectorNonce = randomToken()
    hello(reflector, reflectorNonce)
    const reflected = await nextJson(reflector)
    const reflectorClosed = closed(reflector)
    reflector.send(JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      proof: reflected.serverProof }))
    expect(await reflectorClosed).toBe(4003)

    expect(transport.rendererConnected).toBe(false)
    expect(transport.sessionSnapshot).toBeNull()
    expect(transport.pairing.bootTicketCurrent).toBe(true)
    expect(transport.pairing.generation).toBe(0)
  })

  it('does not seat a socket that passed the handshake but returns no frame', async () => {
    const { port, ticket, transport, logs } = await relay()
    // What a relay withholding "ready" from the renderer looks like to the Host:
    // both proofs were fine, and then nothing authenticated comes back.
    const silent = await pairRenderer(port, ticket, { confirm: false, rendererId: 'held-back' })
    closeActions.push(() => { silent.socket.terminate() })
    expect(transport.rendererConnected).toBe(false)
    // The seat is free: the real renderer pairs with the boot ticket meanwhile.
    const real = await pairRenderer(port, ticket)
    closeActions.push(() => { real.socket.terminate() })
    expect(real.confirmed).toBe(true)
    expect(transport.rendererConnected).toBe(true)
    // If the withheld socket does speak later, it came in on the ticket and may not displace a paired renderer.
    const silentClosed = closed(silent.socket)
    silent.socket.send(JSON.stringify({ type: 'capabilities', protocolVersion: PROTOCOL_VERSION, rendererId: 'held-back',
      capabilities: { composer: 'ok', approvals: 'ok' } }))
    expect(await silentClosed).toBe(4003)
    expect(real.socket.readyState).toBe(WebSocket.OPEN)
    expect(logs.some((line) => /replaced the connected one/u.test(line))).toBe(false)

    // And one that never speaks is dropped two seconds after "ready".
    const other = await relay()
    const mute = await pairRenderer(other.port, other.ticket, { confirm: false })
    closeActions.push(() => { mute.socket.terminate() })
    const started = Date.now()
    expect(await closed(mute.socket)).toBe(4000)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_800)
    expect(other.transport.rendererConnected).toBe(false)
  }, 15_000)

  it('reads nothing more from a socket it gave up on during the handshake', async () => {
    const { port, ticket, transport } = await relay()
    const hello = (clientNonce: string) => JSON.stringify({ type: 'hello', protocolVersion: PROTOCOL_VERSION,
      rendererId: 'renderer-1', keyId: rendererMac.keyId(ticket), clientNonce })

    // A refused first message, with a perfectly good hello right behind it.
    const eager = openRendererSocket(port)
    closeActions.push(() => { eager.terminate() })
    expect(await opened(eager)).toBe(true)
    const answers: string[] = []
    eager.on('message', (data) => answers.push(data.toString()))
    const eagerClosed = closed(eager)
    eager.send(JSON.stringify({ type: 'hello', protocolVersion: '1', rendererId: 'renderer-1' }))
    eager.send(hello(randomToken()))
    expect(await eagerClosed).toBe(4002)
    expect(answers).toEqual([])

    // A correct proof that arrives after the pairing deadline changes nothing.
    const late = openRendererSocket(port)
    closeActions.push(() => { late.terminate() })
    expect(await opened(late)).toBe(true)
    const nonce = randomToken()
    late.send(hello(nonce))
    const challenge = await nextJson(late)
    const lateClosed = closed(late)
    late.once('close', () => {})
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    try {
      late.send(JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
        proof: rendererMac.clientProof(ticket, 'renderer-1', nonce, challenge.serverNonce as string) }))
    } catch { /* the socket may already be closed on this side */ }
    expect(await lateClosed).toBe(4000)
    expect(transport.pairing.generation).toBe(0)
    expect(transport.pairing.bootTicketCurrent).toBe(true)
    expect(transport.rendererConnected).toBe(false)
    // The ticket is untouched: the real renderer pairs normally afterwards.
    const paired = await pairRenderer(port, ticket)
    closeActions.push(() => { paired.socket.terminate() })
    expect(paired.generation).toBe(1)
  }, 10_000)

  it('logs when a newly paired renderer replaces the connected one', async () => {
    const { port, ticket, transport, logs } = await relay()
    const first = await pairRenderer(port, ticket)
    closeActions.push(() => { first.socket.terminate() })
    const firstClosed = closed(first.socket)
    // Same window after a module reload: it holds the current key and takes over.
    const second = await pairRenderer(port, first.nextKey, { rendererId: 'renderer-2' })
    closeActions.push(() => { second.socket.terminate() })
    expect(await firstClosed).toBe(4001)
    expect(second.generation).toBe(2)
    expect(transport.rendererConnected).toBe(true)
    expect(logs.some((line) => /newly paired renderer replaced the connected one \(generation 2\)/u.test(line))).toBe(true)
    for (const line of logs) {
      expect(line).not.toContain(ticket)
      expect(line).not.toContain(first.nextKey)
      expect(line).not.toContain(second.nextKey)
    }
  })

  it('bounds unpaired sockets without letting them keep the real renderer out', async () => {
    const { port, ticket, transport } = await relay()
    const idle: WebSocket[] = []
    for (let count = 0; count < 4; count += 1) {
      const socket = openRendererSocket(port)
      idle.push(socket)
      closeActions.push(() => { socket.terminate() })
      expect(await opened(socket)).toBe(true)
    }
    // Every slot is held by a socket that never pairs. The renderer still gets in:
    // the oldest idle socket is dropped to make room.
    const oldestClosed = closed(idle[0]!)
    const started = Date.now()
    const paired = await pairRenderer(port, ticket)
    closeActions.push(() => { paired.socket.terminate() })
    expect(paired.confirmed).toBe(true)
    expect(await oldestClosed).toBe(1006)
    expect(transport.rendererConnected).toBe(true)
    // A socket that never says hello is dropped after one second; the paired one stays.
    expect(await closed(idle[1]!)).toBe(4000)
    expect(Date.now() - started).toBeLessThan(1_900)
    expect(paired.socket.readyState).toBe(WebSocket.OPEN)
  }, 10_000)

  it('shares one pairing state per Host process so a re-applied plugin keeps the running renderer', async () => {
    const state = processRendererPairingState()
    expect(processRendererPairingState()).toBe(state)
    expect(new RendererPairing(state).bootTicket).toBe(new RendererPairing(processRendererPairingState()).bootTicket)
    expect(createRendererPairingState().bootTicket).not.toBe(state.bootTicket)
    expect(state.bootTicket).toMatch(/^[A-Za-z0-9_-]{43}$/u)

    // Two plugin instances in one Host process: the second honours the key the
    // renderer got from the first, and generations never repeat.
    const shared = createRendererPairingState()
    const first = await relay(new RendererPairing(shared))
    const paired = await pairRenderer(first.port, shared.bootTicket)
    expect(paired.generation).toBe(1)
    paired.socket.terminate()
    first.transport.close()
    const second = await relay(new RendererPairing(shared))
    const resumed = await pairRenderer(second.port, paired.nextKey)
    closeActions.push(() => { resumed.socket.terminate() })
    expect(resumed.generation).toBe(2)
  })

  it('matches the published renderer pairing test vectors', () => {
    const digest = (label: string) => createHash('sha256').update(label).digest('base64url')
    const key = digest('vibecoding test vector token')
    const clientNonce = digest('vibecoding test vector client nonce')
    const serverNonce = digest('vibecoding test vector server nonce')
    const rendererId = 'renderer-vector-1'
    expect(rendererKeyId(key)).toBe('4HqDBalwx6joe5ky')
    expect(rendererServerProof(key, rendererId, clientNonce, serverNonce)).toBe('gPaf6Z9BGtCNa82Yn-OU0sny3Km-NDjvXfERKZJQWwM')
    expect(rendererClientProof(key, rendererId, clientNonce, serverNonce)).toBe('_sWwat4kPgrOi1-ZuH7RBMBr8QiUKzNc3dkbq7OQfG4')
    const next = rendererNextKey(key, clientNonce, serverNonce)
    expect(next).toBe('LgboXYxkhqfuiEza2YwYwHrAlEgOhlCpa2P9RpaVAPE')
    expect(rendererRotatedProof(next, clientNonce, serverNonce)).toBe('aIRKVTrlOAgCk-xYJe6TAHzwK-JvOO4YqFpAOBZM2rk')
    const session = rendererSessionKeys(key, rendererId, clientNonce, serverNonce)
    expect(session.hostToRenderer.toString('hex')).toBe('21a50e7d185317eac007907dce22e9050792acb7171fca9f2fdb1d17756c06d9')
    expect(session.rendererToHost.toString('hex')).toBe('11d1e76819c1b59b2b3596064c519995650fc4a744aa96eb8c5f1e2a8e0399d9')
    const body = '{"type":"ready","protocolVersion":"2","rendererId":"renderer-vector-1","generation":1}'
    expect(rendererFrameMac(session.hostToRenderer, 'host-to-renderer', 1, body)).toBe('drhqlIyPTg-CjdRDkCogmXUphVJZxqLD7lItNipC5vM')
    expect(rendererFrameMac(session.rendererToHost, 'renderer-to-host', 7, body)).toBe('JXo-Z9tE9WHv75M-0WsQE42Mo9O444vdQK2rfw5WZ3k')
    expect(new FrameSealer(session.hostToRenderer, 'host-to-renderer').seal(JSON.parse(body)))
      .toBe(`{"v":1,"n":1,"mac":"drhqlIyPTg-CjdRDkCogmXUphVJZxqLD7lItNipC5vM","body":${JSON.stringify(body)}}`)
    assert.equal(RENDERER_SOCKET_PATH, '/v1/renderer')
  })
})

describe('renderer frames', () => {
  const snapshot = (title: string) => ({ type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
    sampledAt: new Date().toISOString(), ready: true, sessions: [{ sessionId: SESSION_ID, title, cwd: 'C:/work',
      updatedAt: new Date().toISOString(), execution: 'idle' }] })
  type RawSocket = WebSocket & { sendRaw(data: string): void }

  async function paired() {
    const { transport, port, ticket, logs } = await relay()
    const renderer = await pairRenderer(port, ticket)
    closeActions.push(() => { renderer.socket.terminate() })
    const socket = renderer.socket as RawSocket
    socket.send(JSON.stringify(snapshot('genuine')))
    await expect.poll(() => transport.sessionSnapshot?.sessions[0]?.title).toBe('genuine')
    return { transport, logs, socket, session: renderer.session }
  }

  it('drops the connection on an unauthenticated message and uses nothing from it', async () => {
    const { transport, socket, logs } = await paired()
    const ended = closed(socket)
    // What a program on the wire would write: the message format of the protocol, without a valid frame.
    socket.sendRaw(JSON.stringify(snapshot('forged')))
    expect(await ended).toBe(4004)
    expect(transport.rendererConnected).toBe(false)
    expect(transport.sessionSnapshot).toBeNull()
    expect(logs.join('\n')).toMatch(/a message failed authentication after pairing/u)
  })

  it('rejects altered, replayed, reordered and wrong-direction frames', async () => {
    const forge = (session: RendererTestSession, how: string): string => {
      const next = session.sent + 1
      const good = RendererTestSession.frame(session.rendererToHost, 'renderer-to-host', next, snapshot('forged'))
      if (how === 'altered body') return good.replace('forged', 'FORGED')
      if (how === 'altered sequence') return good.replace(`"n":${next}`, `"n":${next + 1}`)
      if (how === 'replayed') return RendererTestSession.frame(session.rendererToHost, 'renderer-to-host', session.sent, snapshot('genuine'))
      if (how === 'skipped sequence') return RendererTestSession.frame(session.rendererToHost, 'renderer-to-host', next + 1, snapshot('forged'))
      if (how === 'host key') return RendererTestSession.frame(session.hostToRenderer, 'renderer-to-host', next, snapshot('forged'))
      if (how === 'host direction') return RendererTestSession.frame(session.hostToRenderer, 'host-to-renderer', next, snapshot('forged'))
      if (how === 'unknown key') return RendererTestSession.frame(Buffer.alloc(32, 7), 'renderer-to-host', next, snapshot('forged'))
      if (how === 'extra version') return good.replace('"v":1', '"v":2')
      throw new Error(how)
    }
    for (const how of ['altered body', 'altered sequence', 'replayed', 'skipped sequence', 'host key', 'host direction',
      'unknown key', 'extra version']) {
      const { transport, socket, session } = await paired()
      const ended = closed(socket)
      socket.sendRaw(forge(session, how))
      expect(await ended, how).toBe(4004)
      expect(transport.sessionSnapshot, how).toBeNull()
    }
  }, 20_000)

  it('does not let a replayed frame from an earlier connection through', async () => {
    const { transport, port, ticket } = await relay()
    const first = await pairRenderer(port, ticket)
    const recorded = RendererTestSession.frame(first.session.rendererToHost, 'renderer-to-host', first.session.sent + 1, snapshot('old connection'))
    first.socket.terminate()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    const second = await pairRenderer(port, first.nextKey)
    closeActions.push(() => { second.socket.terminate() })
    const ended = closed(second.socket)
    // Same sequence number, valid under the old session keys, useless under the new ones.
    ;(second.socket as RawSocket).sendRaw(recorded)
    expect(await ended).toBe(4004)
    expect(transport.sessionSnapshot).toBeNull()
  })

  it('sends an authenticated sign of life every five seconds once the renderer is seated', async () => {
    const { socket } = await paired()
    const started = Date.now()
    const beats: Record<string, unknown>[] = []
    socket.on('message', (data) => beats.push(decodeMessage(socket, data)))
    await expect.poll(() => beats.length, { timeout: 12_000, interval: 100 }).toBe(2)
    expect(beats).toEqual([
      { type: 'ping', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1' },
      { type: 'ping', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1' },
    ])
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000)
    expect(HEARTBEAT_INTERVAL_MS).toBe(5_000)
  }, 20_000)

  it('opens frames strictly in order and never the same frame twice', () => {
    const keys = rendererSessionKeys(randomToken(), 'renderer-1', randomToken(), randomToken())
    const sealer = new FrameSealer(keys.rendererToHost, 'renderer-to-host')
    const frames = [1, 2, 3].map((value) => sealer.seal({ value }))
    const opener = new FrameOpener(keys.rendererToHost, 'renderer-to-host')
    expect(opener.open(frames[1]!)).toBeNull()
    expect(opener.open(frames[0]!)).toEqual({ value: 1 })
    expect(opener.open(frames[0]!)).toBeNull()
    expect(opener.open(frames[2]!)).toBeNull()
    expect(opener.open(frames[1]!)).toEqual({ value: 2 })
    expect(opener.open(frames[2]!)).toEqual({ value: 3 })
    for (const garbage of ['', 'null', '[]', '{}', '{"v":1,"n":4}', frames[2]!.replace('"n":3', '"n":4'),
      JSON.stringify({ v: 1, n: 4, mac: 'x'.repeat(43), body: '{}' }),
      new FrameSealer(keys.hostToRenderer, 'renderer-to-host').seal({ value: 4 })]) {
      expect(new FrameOpener(keys.rendererToHost, 'renderer-to-host').open(garbage)).toBeNull()
    }
    // A body that is valid but not an object is refused as well.
    const scalar = new FrameSealer(keys.rendererToHost, 'renderer-to-host').seal('text')
    expect(new FrameOpener(keys.rendererToHost, 'renderer-to-host').open(scalar)).toBeNull()
  })
})
