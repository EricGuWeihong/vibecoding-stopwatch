import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { WebSocket } from 'ws'

import { catalogLookup, markCompletionRead, markListedCompletionRead, markReadCapability } from '../src/client.js'
import { MARK_READ_PATH, PROTOCOL_VERSION, parseMarkReadCommand, type MarkReadCommand,
  type MarkReadRpcResult } from '../src/protocol.js'
import { createCompanionServer, type CompanionServer } from '../src/server.js'
import { RendererRelayTransport, type HostToClientTransport } from '../src/transport.js'
import { nextJson, pairRenderer, randomToken, signedFetch, type SignedResponse } from './fixtures/auth-client.js'

const TOKEN = randomToken()
const SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const closeActions: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await Promise.all(closeActions.splice(0).map((close) => close()))
})

/** The public face of DSH 0.4 `ctx.uiSession.sessionStatus` (dsh-client-ui-session-status). */
class FakeSessionStatus {
  readonly marks: [string, boolean][] = []
  ready = true
  refuse = false
  statuses = new Map<string, { completionUnread: unknown }>()
  readonly readingReady = { getSnapshot: () => this.ready }
  readonly getSnapshot = () => this.statuses
  async mark(sessionId: string, unread: boolean): Promise<void> {
    if (this.refuse) throw new Error('Reading state is unavailable')
    this.marks.push([sessionId, unread])
    this.statuses.set(sessionId, { completionUnread: unread })
  }
}

/** Cordis' tracing Proxy: methods run against a shadow that inherits the instance. */
function traced<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (object, property) => {
      const value = Reflect.get(object, property)
      if (typeof value !== 'function') return value
      const shadow = Object.create(object) as T
      return (...args: unknown[]) => Reflect.apply(value, shadow, args)
    },
  })
}

describe('mark-read helper (renderer side)', () => {
  it('marks an unread Session read through the public sessionStatus.mark, via the Cordis proxy', async () => {
    const status = new FakeSessionStatus()
    status.statuses.set(SESSION_ID, { completionUnread: true })
    const uiSession = traced({ sessionStatus: traced(status) })
    expect(markReadCapability(uiSession)).toBe('ok')
    expect(await markCompletionRead(uiSession, SESSION_ID)).toBe('cleared')
    expect(status.marks).toEqual([[SESSION_ID, false]])
    expect(await markCompletionRead(uiSession, SESSION_ID)).toBe('already')
    expect(await markCompletionRead(uiSession, 'unknown-session')).toBe('already')
    expect(status.marks).toHaveLength(1)
  })

  it('reports unobserved before the Host reading baseline and failed when Desktop refuses the mark', async () => {
    const status = new FakeSessionStatus()
    status.ready = false
    status.refuse = true
    status.statuses.set(SESSION_ID, { completionUnread: true })
    expect(markReadCapability({ sessionStatus: status })).toBe('unobserved')
    expect(await markCompletionRead({ sessionStatus: status }, SESSION_ID)).toBe('failed')
    expect(status.marks).toHaveLength(0)
  })

  it('sends nothing and reports unsupported for an unknown Desktop shape', async () => {
    // The 0.2.2 private shape is no longer recognised.
    const legacy = { completionUnread: new Set([SESSION_ID]), publishStatus: () => { throw new Error('called') } }
    expect(markReadCapability(legacy)).toBe('missing')
    expect(await markCompletionRead(legacy, SESSION_ID)).toBe('unsupported')
    const noReady = { sessionStatus: { getSnapshot: () => new Map(), mark: async () => { throw new Error('called') } } }
    expect(markReadCapability(noReady)).toBe('missing')
    expect(await markCompletionRead(noReady, SESSION_ID)).toBe('unsupported')
    const odd = new FakeSessionStatus()
    odd.statuses.set(SESSION_ID, { completionUnread: 'yes' })
    expect(await markCompletionRead({ sessionStatus: odd }, SESSION_ID)).toBe('unsupported')
    expect(odd.marks).toHaveLength(0)
    expect(await markCompletionRead(null, SESSION_ID)).toBe('unsupported')
    const throwing = new Proxy({}, { get: () => { throw new Error('revoked') } })
    expect(await markCompletionRead(throwing, SESSION_ID)).toBe('unsupported')
    expect(markReadCapability(throwing)).toBe('missing')
  })

  it('touches only a Session the Watch catalog lists, as questions and approvals do', async () => {
    const status = new FakeSessionStatus()
    status.statuses.set(SESSION_ID, { completionUnread: true })
    const uiSession = { sessionStatus: status }
    // Unlisted covers archived, subagent and unknown Sessions (catalogLookup).
    expect(await markListedCompletionRead(() => 'unlisted', uiSession, SESSION_ID, 'read-1')).toEqual({
      protocolVersion: PROTOCOL_VERSION, sessionId: SESSION_ID, status: 'rejected',
      error: { code: 'SESSION_NOT_LISTED', message: 'SESSION_NOT_LISTED' } })
    expect(await markListedCompletionRead(() => 'pending', uiSession, SESSION_ID, 'read-1'))
      .toMatchObject({ status: 'unavailable', error: { code: 'CATALOG_NOT_READY' } })
    expect(await markListedCompletionRead(() => { throw new Error('revoked') }, uiSession, SESSION_ID, 'read-1'))
      .toMatchObject({ status: 'unavailable', error: { code: 'CATALOG_NOT_READY' } })
    expect(status.marks).toHaveLength(0)
    expect(await markListedCompletionRead(() => 'listed', uiSession, SESSION_ID, 'read-1')).toEqual({
      protocolVersion: PROTOCOL_VERSION, sessionId: SESSION_ID, status: 'ok', commandId: 'read-1', cleared: true })
    expect(status.marks).toEqual([[SESSION_ID, false]])
    // The catalog rule itself: archived and subagent Sessions are unlisted.
    const list = { phase: 'ready', ids: ['a', 'b', 'c'], byId: { a: {}, b: { origin: 'subagent' }, c: {} } }
    const workspaces = { phase: 'ready', archivedSessionIds: ['c'] }
    expect(['a', 'b', 'c'].map((id) => catalogLookup(list, workspaces, id))).toEqual(['listed', 'unlisted', 'unlisted'])
  })
})

describe('mark-read protocol', () => {
  it('accepts exactly protocolVersion, commandId and a session id', () => {
    expect(parseMarkReadCommand({ protocolVersion: PROTOCOL_VERSION, commandId: 'c-1', sessionId: SESSION_ID }))
      .toEqual({ protocolVersion: PROTOCOL_VERSION, commandId: 'c-1', sessionId: SESSION_ID })
    expect(parseMarkReadCommand({ protocolVersion: PROTOCOL_VERSION, commandId: 'c-1', sessionId: 'nope' })).toBeNull()
    expect(parseMarkReadCommand({ protocolVersion: '1', commandId: 'c-1', sessionId: SESSION_ID })).toBeNull()
    expect(parseMarkReadCommand({ protocolVersion: PROTOCOL_VERSION, commandId: 'c-1', sessionId: SESSION_ID, extra: 1 }))
      .toBeNull()
  })
})

class MarkReadTransport implements HostToClientTransport {
  readonly name = 'mark-read-transport'
  readonly exactSessionGuard = true as const
  readonly received: MarkReadCommand[] = []
  constructor(private readonly status: MarkReadRpcResult['status']) {}
  async executeExact(): Promise<never> { throw new Error('not used') }
  async markRead(command: MarkReadCommand): Promise<MarkReadRpcResult> {
    this.received.push(command)
    return this.status === 'ok'
      ? { protocolVersion: PROTOCOL_VERSION, sessionId: command.sessionId, status: 'ok', commandId: command.commandId, cleared: true }
      : { protocolVersion: PROTOCOL_VERSION, sessionId: command.sessionId, status: this.status,
          error: { code: 'X', message: 'X' } }
  }
}

async function startServer(transport: HostToClientTransport): Promise<string> {
  const server: CompanionServer = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16_384,
    maxDraftChars: 8_192, replayTtlMs: 60_000, maxReplayEntries: 16, transport })
  closeActions.push(() => server.close())
  const address = await server.listen()
  return `http://${address.host}:${address.port}`
}

function post(base: string, body: unknown, headers: Record<string, string> = {}, signWith = TOKEN): Promise<SignedResponse> {
  return signedFetch(base, TOKEN, MARK_READ_PATH, { body, headers, signWith })
}

describe('POST /v1/sessions/read', () => {
  const body = { protocolVersion: PROTOCOL_VERSION, commandId: 'read-1', sessionId: SESSION_ID }

  it('maps ok / unsupported / unavailable / rejected to 200 / 501 / 503 / 409', async () => {
    for (const [status, http] of [['ok', 200], ['unsupported', 501], ['unavailable', 503], ['rejected', 409]] as const) {
      const transport = new MarkReadTransport(status)
      const response = await post(await startServer(transport), body)
      expect(response.status).toBe(http)
      expect(response.proofValid).toBe(true)
      expect((response.json() as MarkReadRpcResult).status).toBe(status)
      expect(transport.received).toEqual([body])
    }
  })

  it('refuses a browser origin, a bad proof, a bearer token, a wrong method and an invalid body before reaching the renderer', async () => {
    const transport = new MarkReadTransport('ok')
    const base = await startServer(transport)
    expect((await post(base, body, { origin: 'https://example.com' })).status).toBe(403)
    expect((await post(base, body, {}, randomToken())).status).toBe(401)
    expect((await fetch(`${base}${MARK_READ_PATH}`, { method: 'POST', body: JSON.stringify(body),
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } })).status).toBe(401)
    expect((await signedFetch(base, TOKEN, MARK_READ_PATH, { method: 'GET' })).status).toBe(405)
    expect((await post(base, { ...body, sessionId: '../etc' })).status).toBe(400)
    expect((await post(base, { ...body, note: 'x'.repeat(20_000) })).status).toBe(413)
    expect(transport.received).toHaveLength(0)
  })
})

async function connectedRelay(): Promise<{ transport: RendererRelayTransport; socket: WebSocket; generation: number }> {
  const server = createServer()
  const transport = new RendererRelayTransport()
  const detach = transport.attach(server)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no port')
  const paired = await pairRenderer(address.port, transport.pairing.bootTicket)
  closeActions.push(async () => {
    paired.socket.close(); detach(); transport.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { transport, socket: paired.socket, generation: paired.generation }
}

describe('renderer relay mark-read', () => {
  it('relays the request to the renderer and returns its bounded result', async () => {
    const { transport, socket, generation } = await connectedRelay()
    const request = nextJson(socket)
    const pending = transport.markRead({ protocolVersion: PROTOCOL_VERSION, commandId: 'read-1', sessionId: SESSION_ID })
    const message = await request
    expect(message).toMatchObject({ type: 'read.request', generation, sessionId: SESSION_ID, commandId: 'read-1' })
    socket.send(JSON.stringify({ type: 'read.result', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      generation, requestId: message.requestId, result: { protocolVersion: PROTOCOL_VERSION, sessionId: SESSION_ID,
        status: 'ok', commandId: 'read-1', cleared: false, extra: 'dropped' } }))
    expect(await pending).toEqual({ protocolVersion: PROTOCOL_VERSION, sessionId: SESSION_ID, status: 'ok',
      commandId: 'read-1', cleared: false })
  })

  it('passes unsupported through and rejects a result for another command', async () => {
    const { transport, socket, generation } = await connectedRelay()
    let request = nextJson(socket)
    let pending = transport.markRead({ protocolVersion: PROTOCOL_VERSION, commandId: 'read-1', sessionId: SESSION_ID })
    let message = await request
    socket.send(JSON.stringify({ type: 'read.result', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      generation, requestId: message.requestId, result: { protocolVersion: PROTOCOL_VERSION, sessionId: SESSION_ID,
        status: 'unsupported', error: { code: 'MARK_READ_UNSUPPORTED', message: 'MARK_READ_UNSUPPORTED' } } }))
    expect((await pending).status).toBe('unsupported')

    request = nextJson(socket)
    pending = transport.markRead({ protocolVersion: PROTOCOL_VERSION, commandId: 'read-2', sessionId: SESSION_ID })
    message = await request
    socket.send(JSON.stringify({ type: 'read.result', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      generation, requestId: message.requestId, result: { protocolVersion: PROTOCOL_VERSION, sessionId: SESSION_ID,
        status: 'ok', commandId: 'read-other', cleared: true } }))
    expect(await pending).toMatchObject({ status: 'unavailable', error: { code: 'INVALID_MARK_READ_RESULT' } })
  })

  it('reports the markRead capability and answers unavailable without a renderer', async () => {
    const { transport, socket, generation } = await connectedRelay()
    socket.send(JSON.stringify({ type: 'capabilities', protocolVersion: PROTOCOL_VERSION, rendererId: 'renderer-1',
      capabilities: { composer: 'ok', approvals: 'ok', questions: 'ok', markRead: 'ok' } }))
    await expect.poll(() => transport.capabilities?.markRead).toBe('ok')
    socket.close()
    await expect.poll(() => transport.rendererConnected).toBe(false)
    expect(await transport.markRead({ protocolVersion: PROTOCOL_VERSION, commandId: 'read-3', sessionId: SESSION_ID }))
      .toMatchObject({ status: 'unavailable', error: { code: 'RENDERER_UNAVAILABLE' } })
  })
})
