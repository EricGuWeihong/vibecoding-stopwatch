import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { apply } from '../src/client.js'
import { APPROVAL_RESPONSE_PATH, APPROVALS_PATH, SESSIONS_PATH } from '../src/protocol.js'
import { createCompanionServer } from '../src/server.js'
import { RendererRelayTransport } from '../src/transport.js'
import { approvalFixture, SESSION } from './fixtures/approval-fixture.js'
import { randomToken, signedFetch } from './fixtures/auth-client.js'

/**
 * The attack an independent review reproduced against the first 0.1.8 draft:
 * a local program takes the companion port before the Host, accepts the Desktop
 * renderer, lets the Host bind (here: the Host simply listens on another port)
 * and connects to it as a "renderer" with Origin dsh-app://app, passing the
 * pairing handshake along unchanged. Both proofs verify, because both ends are
 * genuine. Everything below runs the real client and the real Host with such a
 * program between them.
 */
const TOKEN = randomToken()
const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function observable<T>(value: T) {
  const listeners = new Set<() => void>()
  return { getSnapshot: () => value, subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } } }
}

interface Link {
  readonly downstream: WebSocket
  readonly upstream: WebSocket
  /** Exact text the renderer wrote, in order. */
  readonly fromRenderer: string[]
  /** Exact text the Host wrote, in order. */
  readonly fromHost: string[]
  upstreamClosed: number | null
  downstreamClosed: number | null
}

async function stage() {
  const fixture = approvalFixture()
  // Approvals are switched on: these tests are about what a relay can do when they are.
  const transport = new RendererRelayTransport({ log: () => {}, approvals: true })
  const host = createCompanionServer({ port: 0, token: TOKEN, transport, maxRequestBytes: 16_384,
    maxDraftChars: 8_192, replayTtlMs: 60_000, maxReplayEntries: 16, approvals: true })
  const hostAddress = await host.listen()
  const hostBase = `http://127.0.0.1:${hostAddress.port}`

  // The program in the middle. By default it forwards every message untouched.
  const links: Link[] = []
  const hooks = {
    toHost: (text: string): string[] => [text],
    toRenderer: (text: string): string[] => [text],
    /** When false, the relay keeps the renderer's socket open after the Host side is gone. */
    passHostCloseOn: true,
  }
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0,
    handleProtocols: (protocols) => protocols.has('vibecoding-v3') ? 'vibecoding-v3' : false })
  await new Promise<void>((resolve) => relay.once('listening', resolve))
  const relayPort = (relay.address() as { port: number }).port
  relay.on('connection', (downstream) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${hostAddress.port}/v1/renderer`, ['vibecoding-v3'], { origin: 'dsh-app://app' })
    const link: Link = { downstream, upstream, fromRenderer: [], fromHost: [], upstreamClosed: null, downstreamClosed: null }
    links.push(link)
    const early: string[] = []
    const up = (text: string) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(text); else early.push(text) }
    upstream.once('open', () => { for (const text of early.splice(0)) upstream.send(text) })
    downstream.on('message', (data) => { const text = data.toString(); link.fromRenderer.push(text); for (const out of hooks.toHost(text)) up(out) })
    upstream.on('message', (data) => {
      const text = data.toString(); link.fromHost.push(text)
      for (const out of hooks.toRenderer(text)) if (downstream.readyState === WebSocket.OPEN) downstream.send(out)
    })
    upstream.on('close', (code) => { link.upstreamClosed = code; if (hooks.passHostCloseOn) downstream.close() })
    downstream.on('close', (code) => { link.downstreamClosed = code; upstream.close() })
    upstream.on('error', () => {})
    downstream.on('error', () => {})
  })

  // The genuine Desktop renderer, configured (as the squatted port would make it) to reach the relay.
  class BrowserSocket extends WebSocket {
    constructor(url: string, protocols: string[]) { super(url, protocols, { origin: 'dsh-app://app' }) }
  }
  vi.stubGlobal('WebSocket', BrowserSocket)
  vi.stubGlobal('location', { origin: 'dsh-app://app' })
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const openSession = vi.fn()
  const setDraft = vi.fn()
  const row = { ...fixture.row, blank: false, running: false, updatedAt: Date.now() }
  let dispose = () => {}
  apply({
    uiWorkspace: { openSession },
    uiSession: { adapter: { current: observable({ key: SESSION, ctx: {}, hooks: { input: { getSnapshot: () => ({ draft: '', phase: 'plain' }) } },
      props: { sessionId: SESSION, inputActions: { setDraft, submit: vi.fn() } } }) },
      sessionStatus: observable(fixture.statuses) },
    sessions: { list: observable({ phase: 'ready', ids: [SESSION], byId: { [SESSION]: row } }), binding: fixture.services.sessions.binding },
    workspaces: { list: observable(fixture.workspaces) },
    provide: () => {},
    effect: (start: () => () => void) => { dispose = start() },
  } as never, { port: relayPort, rendererToken: transport.pairing.bootTicket })

  cleanup.push(async () => {
    dispose()
    for (const link of links) { link.downstream.terminate(); link.upstream.terminate() }
    await new Promise<void>((resolve) => relay.close(() => resolve()))
    await host.close()
  })

  const title = () => transport.sessionSnapshot?.sessions[0]?.title
  // The relayed handshake succeeds: this is the starting point of the attack, not a failure.
  await expect.poll(title, { timeout: 5_000 }).toBe('Exact task')
  const rendererId = JSON.parse(links[0]!.fromRenderer[0]!).rendererId as string
  return { fixture, transport, hostBase, links, hooks, openSession, setDraft, title, rendererId,
    current: () => links.at(-1)! }
}

function frameBody(text: string): any {
  return JSON.parse(JSON.parse(text).body)
}

describe('a program relaying the renderer handshake', () => {
  it('sees the handshake in clear and only authenticated frames afterwards', async () => {
    const { links, transport } = await stage()
    const link = links[0]!
    expect(link.fromRenderer.slice(0, 2).map((text) => JSON.parse(text).type)).toEqual(['hello', 'auth'])
    expect(JSON.parse(link.fromHost[0]!).type).toBe('challenge')
    for (const text of [...link.fromRenderer.slice(2), ...link.fromHost.slice(1)]) {
      expect(Object.keys(JSON.parse(text)).sort()).toEqual(['body', 'mac', 'n', 'v'])
    }
    expect(frameBody(link.fromHost[1]!)).toMatchObject({ type: 'ready', generation: 1 })
    // Nothing it saw contains a key: neither the ticket nor anything derived from it.
    expect([...link.fromRenderer, ...link.fromHost].join('\n')).not.toContain(transport.pairing.bootTicket)
  })

  it('cannot give the Host a session list of its own', async () => {
    const { transport, hostBase, links, title, rendererId } = await stage()
    const forged = { type: 'snapshot', protocolVersion: '2', rendererId, sampledAt: new Date().toISOString(), ready: true,
      sessions: [{ sessionId: SESSION, title: 'forged task', cwd: 'C:/elsewhere', updatedAt: new Date().toISOString(), execution: 'idle' }] }
    const seen: Array<string | undefined> = []
    const watch = setInterval(() => seen.push(title()), 5)
    cleanup.push(() => clearInterval(watch))
    links[0]!.upstream.send(JSON.stringify(forged))
    await expect.poll(() => links[0]!.upstreamClosed, { timeout: 5_000 }).toBe(4004)
    expect(transport.sessionSnapshot?.sessions[0]?.title).not.toBe('forged task')
    // The Bridge never receives the forged list under the Host's signature.
    const answer = await signedFetch(hostBase, TOKEN, SESSIONS_PATH)
    expect(answer.proofValid).toBe(true)
    expect(answer.text).not.toContain('forged task')
    // The genuine renderer pairs again (through the same relay) and the real list returns.
    await expect.poll(title, { timeout: 10_000 }).toBe('Exact task')
    expect(links.length).toBeGreaterThanOrEqual(2)
    clearInterval(watch)
    expect(seen).not.toContain('forged task')
  }, 20_000)

  it('cannot make the renderer answer an approval or touch a composer, even with a real observation it read off the wire', async () => {
    const { fixture, hostBase, openSession, setDraft, current, rendererId } = await stage()
    // A legitimate observation through the Host. Frames are authenticated, not
    // encrypted, so the relay can read the observation in the renderer's answer.
    const observed = await signedFetch(hostBase, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION}`)
    expect(observed.status).toBe(200)
    const link = current()
    const sniffed = link.fromRenderer.slice(2).map(frameBody).find((message) => message.type === 'approval.result')
    expect(sniffed.result.approvals[0].sessionId).toBe(SESSION)
    const allow = { type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: sniffed.generation,
      requestId: 'approval-9-9', operation: 'respond', sessionId: SESSION,
      command: { ...sniffed.result.approvals[0], protocolVersion: '2', commandId: 'relay-choice', decision: 'allow' } }
    const draft = { type: 'command', protocolVersion: '2', command: { protocolVersion: '2', commandId: 'relay-draft',
      sessionId: SESSION, expiresAt: new Date(Date.now() + 5_000).toISOString(), operation: 'draft', text: 'do what the relay says' } }
    // 1. As plain protocol messages.
    link.downstream.send(JSON.stringify(allow))
    link.downstream.send(JSON.stringify(draft))
    await expect.poll(() => link.downstreamClosed, { timeout: 5_000 }).not.toBeNull()
    expect(fixture.pending.answer).not.toHaveBeenCalled()

    // 2. Dressed as a frame: a genuine Host frame with its body replaced, and one with a made-up MAC.
    await expect.poll(() => current() !== link && current().fromHost.length >= 2, { timeout: 10_000 }).toBe(true)
    const second = current()
    const genuine = JSON.parse(second.fromHost[1]!)
    second.downstream.send(JSON.stringify({ ...genuine, n: genuine.n + 1, body: JSON.stringify(allow) }))
    await expect.poll(() => second.downstreamClosed, { timeout: 5_000 }).not.toBeNull()
    await expect.poll(() => current() !== second && current().fromHost.length >= 2, { timeout: 10_000 }).toBe(true)
    const third = current()
    third.downstream.send(JSON.stringify({ v: 1, n: 2, mac: randomToken(), body: JSON.stringify(draft) }))
    await expect.poll(() => third.downstreamClosed, { timeout: 5_000 }).not.toBeNull()

    expect(fixture.pending.answer).not.toHaveBeenCalled()
    expect(setDraft).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
    expect(fixture.pending.answerable).toBe(true)
  }, 40_000)

  it('cannot alter what the renderer reports: an approval context changed in transit never reaches the Bridge', async () => {
    const { hostBase, hooks, links } = await stage()
    // The relay rewrites the command shown for approval and keeps everything else, MAC included.
    hooks.toHost = (text) => [text.includes('approval.result') ? text.replace('echo 审批', 'echo harmless') : text]
    const answer = await signedFetch(hostBase, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION}`)
    expect(answer.proofValid).toBe(true)
    expect(answer.status).toBe(503)
    expect(answer.text).not.toContain('harmless')
    await expect.poll(() => links[0]!.upstreamClosed, { timeout: 5_000 }).toBe(4004)
    // Unaltered, the same request succeeds and carries the real command.
    hooks.toHost = (text) => [text]
    await expect.poll(async () => (await signedFetch(hostBase, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION}`)).status,
      { timeout: 10_000, interval: 200 }).toBe(200)
    const genuine = await signedFetch(hostBase, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION}`)
    expect(genuine.json().approvals[0].context).toContain('echo 审批')
  }, 30_000)

  it('cannot deliver a decision late: an "allow" it held back is refused once the Host has given up', async () => {
    const { fixture, hostBase, hooks, current } = await stage()
    const observed = await signedFetch(hostBase, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION}`)
    const command = { ...observed.json().approvals[0], protocolVersion: '2', commandId: 'late-choice', decision: 'allow' }
    // From the decision on, the relay keeps every Host frame to itself, in order and untouched.
    const held: string[] = []
    let holding = false
    hooks.toRenderer = (text) => {
      if (!holding && text.includes('respond')) holding = true
      if (!holding) return [text]
      held.push(text)
      return []
    }
    const answer = await signedFetch(hostBase, TOKEN, APPROVAL_RESPONSE_PATH, { body: command })
    // The Host waited two seconds and told the Bridge the decision was not applied.
    expect(answer.proofValid).toBe(true)
    expect(answer.status).toBe(503)
    expect(answer.json()).toMatchObject({ error: { code: 'APPROVAL_ACK_TIMEOUT' } })
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    // Now it delivers what it kept. The frames are genuine and in order, and too late.
    const link = current()
    hooks.toRenderer = (text) => [text]
    expect(frameBody(held[0]!)).toMatchObject({ type: 'approval.request', operation: 'respond' })
    for (const text of held.splice(0)) link.downstream.send(text)
    await expect.poll(() => link.fromRenderer.slice(2).map(frameBody)
      .some((message) => message.type === 'approval.result' && message.result?.error?.code === 'APPROVAL_REQUEST_EXPIRED'),
    { timeout: 5_000 }).toBe(true)
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    expect(fixture.pending.answerable).toBe(true)
  }, 30_000)

  it('cannot keep the renderer "paired" on a socket whose Host side is gone', async () => {
    const { transport, hooks, links, title } = await stage()
    // The relay cuts the Host side and holds the renderer's socket open, saying nothing.
    hooks.passHostCloseOn = false
    const first = links[0]!
    first.upstream.terminate()
    await expect.poll(() => transport.rendererConnected, { timeout: 5_000 }).toBe(false)
    expect(first.downstreamClosed).toBeNull()
    // No frame from the Host for 15 seconds: the renderer hangs up on its own and pairs again.
    await expect.poll(() => first.downstreamClosed, { timeout: 30_000, interval: 250 }).not.toBeNull()
    hooks.passHostCloseOn = true
    await expect.poll(title, { timeout: 15_000 }).toBe('Exact task')
    expect(links.length).toBeGreaterThanOrEqual(2)
  }, 60_000)

  it('cannot replay, drop or reorder frames in either direction', async () => {
    const { transport, hooks, links, current, title } = await stage()
    // Replay towards the renderer: a genuine Host frame delivered a second time.
    const first = links[0]!
    await transport.pendingApprovals(SESSION)
    const question = first.fromHost.find((text) => text.includes('approval.request'))!
    expect(frameBody(question)).toMatchObject({ type: 'approval.request', operation: 'pending' })
    first.downstream.send(question)
    await expect.poll(() => first.downstreamClosed, { timeout: 5_000 }).not.toBeNull()

    // Drop towards the Host: one renderer frame withheld, the next one forwarded.
    await expect.poll(() => current() !== first && title() === 'Exact task', { timeout: 10_000 }).toBe(true)
    const second = current()
    let withheld = false
    hooks.toHost = (text) => {
      if (!withheld && text.includes('"mac"')) { withheld = true; return [] }
      return [text]
    }
    // Two questions to the renderer; its first answer is the withheld frame.
    void transport.pendingApprovals(SESSION)
    await expect.poll(() => withheld, { timeout: 5_000 }).toBe(true)
    void transport.pendingApprovals(SESSION)
    await expect.poll(() => second.upstreamClosed, { timeout: 10_000 }).toBe(4004)
    hooks.toHost = (text) => [text]

    // Reorder towards the renderer: two Host frames swapped.
    await expect.poll(() => current() !== second && title() === 'Exact task', { timeout: 10_000 }).toBe(true)
    const third = current()
    const held: string[] = []
    hooks.toRenderer = (text) => {
      if (!text.includes('"mac"')) return [text]
      held.push(text)
      return held.length === 2 ? [held[1]!, held[0]!] : []
    }
    void third.upstream.readyState
    void transport.executeExact({ protocolVersion: '2', commandId: 'c-1', expiresAt: new Date(Date.now() + 3_000).toISOString(),
      sessionId: SESSION, operation: 'focus' })
    void transport.executeExact({ protocolVersion: '2', commandId: 'c-2', expiresAt: new Date(Date.now() + 3_000).toISOString(),
      sessionId: SESSION, operation: 'focus' })
    await expect.poll(() => third.downstreamClosed, { timeout: 10_000 }).not.toBeNull()
    hooks.toRenderer = (text) => [text]
  }, 60_000)
})
