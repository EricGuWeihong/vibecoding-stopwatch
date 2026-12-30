import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, resolveClientConfig } from '../src/client.js'
import { DSH_COMPANION_BOOT_GLOBAL } from '../src/client-bootstrap.js'
import { approvalFixture, SESSION } from './fixtures/approval-fixture.js'
import { HostTestSession, randomToken, rendererMac, RendererTestSession } from './fixtures/auth-client.js'
import { questionFixture } from './fixtures/question-fixture.js'

// Pairing and frame checks use WebCrypto, which completes on the real event loop
// even while the test controls timers. Captured before any fake timers are installed.
const realSetTimeout = globalThis.setTimeout

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1) {
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5))
  }
  if (!condition()) throw new Error(`timed out waiting for ${label}`)
}

/** Lets already-started WebCrypto work finish, to show that nothing further happens. */
async function quiesce(): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt += 1) await new Promise<void>((resolve) => realSetTimeout(resolve, 5))
}

/**
 * The browser WebSocket as the client sees it, with the test playing the Host.
 * `sent` holds the client's messages already verified and unwrapped; `raw` holds
 * the exact text it put on the wire.
 */
class FakeSocket extends EventTarget {
  static OPEN = 1
  static instances: FakeSocket[] = []
  readyState = 0
  sent: Record<string, unknown>[] = []
  raw: string[] = []
  throwSend = false
  /** A peer that never completes the close handshake: close() is requested but no close event follows. */
  holdClose = false
  host: HostTestSession | null = null
  constructor(readonly url: string, readonly protocols: string[]) {
    super()
    FakeSocket.instances.push(this)
  }
  send(text: string) {
    if (this.throwSend) throw new Error('simulated transport failure')
    this.raw.push(text)
    // Once the handshake is done the client may write frames only; open() throws otherwise.
    this.sent.push(this.host === null ? JSON.parse(text) : this.host.open(text))
  }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  close() {
    if (this.holdClose) { this.readyState = 2; return }
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
  /** Deliver a message from the Host: a frame once paired, plain JSON during the handshake. */
  message(value: unknown) { this.messageRaw(this.host === null ? JSON.stringify(value) : this.host.seal(value)) }
  /** Deliver exact bytes, as a program on the wire could. */
  messageRaw(text: string) { this.dispatchEvent(new MessageEvent('message', { data: text })) }
  types() { return this.sent.map((message) => message.type) }
  find(type: string) { return this.sent.find((message) => message.type === type) }
}

function observable<T>(initial: T) {
  let value = initial
  let broken = false
  const listeners = new Set<() => void>()
  return {
    getSnapshot() { if (broken) throw new Error('simulated source teardown'); return value },
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    set(next: T) { value = next; for (const fn of listeners) fn() },
    break() { broken = true },
    notify() { for (const fn of listeners) fn() },
    listeners,
  }
}

/** DSH 0.4 client-modules hands `apply` a synced-configuration Proxy: every string
 * property reads as a reference whose `get()` is the synced value (none here). */
function syncedConfigProxy(values: Record<string, unknown> = {}): object {
  return new Proxy({}, {
    get: (_target, property) => typeof property === 'string'
      ? { get: () => values[property], getSnapshot: () => values[property], subscribe: () => () => {} }
      : undefined,
    has: (_target, property) => typeof property === 'string' && Object.hasOwn(values, property),
    ownKeys: () => Object.keys(values),
    set: () => false,
  })
}

interface BootOptions {
  approvalServices?: any
  /** Pass the key through plugin config (default) or leave it to the injected page global. */
  config?: unknown
  origin?: string
}

function boot(options: BootOptions = {}) {
  const approvalServices = options.approvalServices
  vi.useFakeTimers()
  FakeSocket.instances = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('location', { origin: options.origin ?? 'dsh-app://app' })
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
  const key = randomToken()
  const current = observable<any>(undefined)
  const sessions = observable(approvalServices?.sessions.list.getSnapshot() ?? { phase: 'ready', ids: [], byId: {} })
  const workspaces = observable(approvalServices?.workspaces.list.getSnapshot() ?? { phase: 'ready', state: 'idle', archivedSessionIds: [] })
  const statuses = observable(approvalServices?.uiSession.sessionStatus.getSnapshot() ?? new Map())
  const openSession = vi.fn()
  let dispose = () => {}
  const context = { uiWorkspace: { openSession }, uiSession: { adapter: { current }, sessionStatus: statuses },
    sessions: { list: sessions, ...(approvalServices ? { binding: approvalServices.sessions.binding } : {}) }, workspaces: { list: workspaces }, provide: vi.fn(),
    effect(fn: () => () => void) { dispose = fn() } } as never
  apply(context, options.config ?? { rendererToken: key })
  return { key, current, sessions, workspaces, statuses, openSession, context, dispose: () => dispose(),
    socket: FakeSocket.instances[0]! }
}

/** Play the Host's side of the pairing handshake on a fake socket. */
async function pair(socket: FakeSocket, key: string, generation = 1, approvals = true) {
  socket.open()
  await until(() => socket.find('hello') !== undefined, 'hello')
  const hello = socket.find('hello') as { rendererId: string; keyId: string; clientNonce: string }
  expect(hello.keyId).toBe(rendererMac.keyId(key))
  const serverNonce = randomToken()
  socket.message({ type: 'challenge', protocolVersion: '2', rendererId: hello.rendererId, serverNonce,
    serverProof: rendererMac.serverProof(key, hello.rendererId, hello.clientNonce, serverNonce) })
  await until(() => socket.find('auth') !== undefined, 'auth')
  expect(socket.find('auth')!.proof).toBe(rendererMac.clientProof(key, hello.rendererId, hello.clientNonce, serverNonce))
  // From here both directions are frames under keys only the two key holders can derive.
  socket.host = new HostTestSession(key, hello.rendererId, hello.clientNonce, serverNonce)
  socket.message({ type: 'ready', protocolVersion: '2', rendererId: hello.rendererId, generation, approvals })
  await until(() => socket.find('rotated') !== undefined, 'rotated')
  const nextKey = rendererMac.nextKey(key, hello.clientNonce, serverNonce)
  expect(socket.find('rotated')!.proof).toBe(rendererMac.rotatedProof(nextKey, hello.clientNonce, serverNonce))
  return { rendererId: hello.rendererId, nextKey, host: socket.host }
}

/** Run the handshake up to the point where the client has verified the Host and sent `auth`. */
async function challengeOnly(socket: FakeSocket, key: string) {
  socket.open()
  await until(() => socket.find('hello') !== undefined, 'hello')
  const hello = socket.find('hello') as { rendererId: string; clientNonce: string }
  const serverNonce = randomToken()
  socket.message({ type: 'challenge', protocolVersion: '2', rendererId: hello.rendererId, serverNonce,
    serverProof: rendererMac.serverProof(key, hello.rendererId, hello.clientNonce, serverNonce) })
  await until(() => socket.find('auth') !== undefined, 'auth')
  return { rendererId: hello.rendererId, clientNonce: hello.clientNonce, serverNonce }
}

function draftCommand(commandId: string) {
  return { type: 'command', protocolVersion: '2', command: { protocolVersion: '2', commandId, sessionId: SESSION,
    expiresAt: new Date(Date.now() + 5_000).toISOString(), operation: 'draft', text: 'injected text' } }
}

const globals = globalThis as unknown as Record<string, unknown>

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete globals[DSH_COMPANION_BOOT_GLOBAL]
})

describe('Desktop plugin runtime containment (mock only)', () => {
  it('connects with the bootstrap port and key when DSH 0.4 passes its synced-configuration Proxy', async () => {
    const key = randomToken()
    globals[DSH_COMPANION_BOOT_GLOBAL] = { port: 27971, rendererToken: key, bootId: 'boot-1' }
    const app = boot({ config: syncedConfigProxy() })
    expect(app.socket?.url).toBe('ws://127.0.0.1:27971/v1/renderer')
    expect(app.socket?.protocols).toEqual(['vibecoding-v3'])
    app.socket.open()
    await until(() => app.socket.find('hello') !== undefined, 'hello')
    expect(app.socket.find('hello')!.keyId).toBe(rendererMac.keyId(key))
    app.dispose()
  })

  it('uses a synced value only when it has the right type', async () => {
    const key = randomToken()
    globals[DSH_COMPANION_BOOT_GLOBAL] = { port: 27971, rendererToken: key }
    const app = boot({ config: syncedConfigProxy({ port: 28001, rendererToken: 7 }) })
    expect(app.socket?.url).toBe('ws://127.0.0.1:28001/v1/renderer')
    app.socket.open()
    await until(() => app.socket.find('hello') !== undefined, 'hello')
    expect(app.socket.find('hello')!.keyId).toBe(rendererMac.keyId(key))
    app.dispose()
  })

  it('reconnects from the heartbeat when the socket closed without delivering a close event', async () => {
    const app = boot()
    app.socket.open()
    // The relay dropped but the page never ran the close listener (lost event / suspended timer).
    app.socket.readyState = 3
    expect(FakeSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.instances).toHaveLength(2)
    // A late close event from the abandoned socket must not schedule a second reconnect.
    app.socket.dispatchEvent(new Event('close'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.instances).toHaveLength(2)
    app.dispose()
  })

  it('replaces a connection attempt stuck in CONNECTING for more than 15 seconds', async () => {
    const app = boot()
    expect(app.socket.readyState).toBe(0)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(FakeSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.instances).toHaveLength(2)
    app.dispose()
  })

  it('coalesces rapid UI source updates away from synchronous observer callbacks', async () => {
    const app = boot()
    await pair(app.socket, app.key)
    // The capability report is sent once per connection and again only when it changes.
    expect(app.socket.types()).toEqual(['hello', 'auth', 'capabilities', 'snapshot', 'rotated'])
    for (let i = 0; i < 100; i++) app.sessions.notify()
    await quiesce()
    expect(app.socket.sent.length).toBe(5)
    await vi.advanceTimersByTimeAsync(25)
    await until(() => app.socket.sent.length === 6, 'the coalesced snapshot')
    expect(app.socket.types()).toEqual(['hello', 'auth', 'capabilities', 'snapshot', 'rotated', 'snapshot'])
    app.dispose()
  })

  it('contains source and socket failures instead of throwing into the app UI loop', async () => {
    const app = boot()
    await pair(app.socket, app.key)
    app.sessions.break()
    expect(() => app.sessions.notify()).not.toThrow()
    await vi.advanceTimersByTimeAsync(25)
    await until(() => app.socket.sent.at(-1)?.type === 'snapshot.error', 'the projection error')
    expect(app.socket.sent.at(-1)).toMatchObject({
      type: 'snapshot.error',
      stage: 'sessions',
    })
    app.socket.throwSend = true
    expect(() => app.workspaces.notify()).not.toThrow()
    await vi.advanceTimersByTimeAsync(5_000)
    await quiesce()
    app.dispose()
  })

  it('hot-reload disposal removes subscriptions, timers and outbound connections', async () => {
    const app = boot()
    await pair(app.socket, app.key)
    app.sessions.notify()
    await quiesce()
    const sent = app.socket.sent.length
    app.dispose()
    expect(app.sessions.listeners.size).toBe(0)
    expect(app.workspaces.listeners.size).toBe(0)
    expect(app.current.listeners.size).toBe(0)
    expect(app.statuses.listeners.size).toBe(0)
    await vi.advanceTimersByTimeAsync(20_000)
    await quiesce()
    expect(FakeSocket.instances.length).toBe(1)
    expect(app.socket.sent.length).toBe(sent)
  })

  it('ignores old socket events after reconnect and never forwards their work into a new relay', async () => {
    const app = boot()
    const first = await pair(app.socket, app.key)
    app.socket.close()
    await vi.advanceTimersByTimeAsync(250)
    const newer = FakeSocket.instances[1]!
    await pair(newer, first.nextKey, 2)
    const count = newer.sent.length
    app.socket.message({ type: 'command', protocolVersion: '2', command: { protocolVersion: '2',
      commandId: 'stale', sessionId: 'wrong', expiresAt: new Date(Date.now() + 500).toISOString(), operation: 'focus' } })
    app.socket.dispatchEvent(new Event('open'))
    app.socket.dispatchEvent(new Event('close'))
    await vi.advanceTimersByTimeAsync(400)
    await quiesce()
    expect(newer.sent.length).toBe(count)
    expect(FakeSocket.instances.length).toBe(2)
    app.dispose()
  })

  it('apply routes authenticated generation-scoped approval observation and explicit response', async () => {
    const fixture = approvalFixture()
    const app = boot({ approvalServices: fixture.services })
    const { rendererId } = await pair(app.socket, app.key, 7)
    app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 7,
      requestId: 'approval-7-1', operation: 'pending', sessionId: SESSION })
    await until(() => app.socket.find('approval.result') !== undefined, 'the observation')
    const observationResult: any = app.socket.sent.find(message => message.type === 'approval.result')
    expect(observationResult).toMatchObject({ generation: 7, requestId: 'approval-7-1', result: { status: 'ok', sessionId: SESSION } })
    const command = { ...observationResult.result.approvals[0], protocolVersion: '2', commandId: 'choice-apply', decision: 'deny' }
    app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 6,
      requestId: 'stale-generation', operation: 'respond', sessionId: SESSION, command })
    await quiesce()
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 7,
      requestId: 'approval-7-2', operation: 'respond', sessionId: SESSION, command })
    await until(() => app.socket.sent.at(-1)?.requestId === 'approval-7-2', 'the decision receipt')
    expect(fixture.pending.answer).toHaveBeenCalledExactlyOnceWith('rejected')
    expect(app.socket.sent.at(-1)).toMatchObject({ type: 'approval.result', result: { status: 'ok', commandId: 'choice-apply' } })
    app.dispose()
  })

  it('creates no approval executor unless the Host says approvals are relayed', async () => {
    // Anything but the literal true, including a missing value (null here), leaves approvals off.
    for (const ready of [false, null, 'true', 1]) {
      const fixture = approvalFixture()
      const app = boot({ approvalServices: fixture.services })
      const { rendererId } = await pair(app.socket, app.key, 1, ready as boolean)
      // Even a correctly framed, timely request from the Host is refused: there is nothing to carry it out.
      app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 1,
        requestId: 'approval-1-1', operation: 'pending', sessionId: SESSION })
      app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 1,
        requestId: 'approval-1-2', operation: 'respond', sessionId: SESSION, command: { ...fixture.command(), decision: 'allow' } })
      await until(() => app.socket.sent.filter((message) => message.type === 'approval.result').length === 2, 'two refusals')
      for (const answer of app.socket.sent.filter((message) => message.type === 'approval.result') as any[]) {
        expect(answer.result).toMatchObject({ status: 'rejected', error: { code: 'APPROVALS_DISABLED' } })
        expect(answer.result.approvals).toBeUndefined()
      }
      expect(fixture.pending.answer).not.toHaveBeenCalled()
      app.dispose()
      vi.useRealTimers()
    }
  })

  it('apply routes generation-scoped question observation and answer, and reports the capability', async () => {
    const fixture = questionFixture()
    const app = boot({ approvalServices: fixture.services })
    // Questions are relayed whatever the approvals setting says; here it is off.
    const { rendererId } = await pair(app.socket, app.key, 4, false)
    await until(() => app.socket.find('capabilities') !== undefined && app.socket.find('snapshot') !== undefined,
      'capabilities and snapshot')
    expect(app.socket.find('capabilities')).toMatchObject({ capabilities: { questions: 'ok' } })
    expect(app.socket.find('snapshot')).toMatchObject({
      sessions: [{ sessionId: SESSION, execution: 'running', waiting: 'question' }] })
    app.socket.message({ type: 'question.request', protocolVersion: '2', rendererId, generation: 4,
      requestId: 'question-4-1', operation: 'pending', sessionId: SESSION })
    await until(() => app.socket.find('question.result') !== undefined, 'the observation')
    const observed: any = app.socket.find('question.result')
    expect(observed).toMatchObject({ generation: 4, requestId: 'question-4-1', result: { status: 'ok', sessionId: SESSION } })
    const { kind: _kind, answerable: _answerable, questions: _questions, ...identity } = observed.result.questions[0]
    const command = { ...identity, protocolVersion: '2', commandId: 'answer-apply',
      answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Windows'] }] }
    app.socket.message({ type: 'question.request', protocolVersion: '2', rendererId, generation: 3, deadlineAt: Date.now() + 2_000,
      requestId: 'stale-generation', operation: 'respond', sessionId: SESSION, command })
    await quiesce()
    expect(fixture.answer).not.toHaveBeenCalled()
    // Without the Host's deadline, or past it, an answer is refused and nothing is answered.
    for (const [requestId, deadline] of [['no-deadline', undefined], ['expired', Date.now() - 1], ['too-long', Date.now() + 60_000]] as const) {
      app.socket.message({ type: 'question.request', protocolVersion: '2', rendererId, generation: 4,
        ...(deadline === undefined ? {} : { deadlineAt: deadline }), requestId, operation: 'respond', sessionId: SESSION, command })
      await until(() => app.socket.sent.at(-1)?.requestId === requestId, requestId)
      expect(app.socket.sent.at(-1)).toMatchObject({ type: 'question.result',
        result: { status: 'unavailable', error: { code: 'QUESTION_REQUEST_EXPIRED' } } })
    }
    expect(fixture.answer).not.toHaveBeenCalled()
    app.socket.message({ type: 'question.request', protocolVersion: '2', rendererId, generation: 4, deadlineAt: Date.now() + 2_000,
      requestId: 'question-4-2', operation: 'respond', sessionId: SESSION, command })
    await until(() => app.socket.sent.at(-1)?.requestId === 'question-4-2', 'the answer receipt')
    expect(fixture.answer).toHaveBeenCalledExactlyOnceWith({ answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Windows'] }] })
    expect(app.socket.sent.at(-1)).toMatchObject({ type: 'question.result', result: { status: 'ok', commandId: 'answer-apply' } })
    app.dispose()
  })

  it('apply never executes approval messages from a disconnected socket', async () => {
    const fixture = approvalFixture()
    const app = boot({ approvalServices: fixture.services })
    const first = await pair(app.socket, app.key)
    const rendererId = first.rendererId
    app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 1,
      requestId: 'approval-1-1', operation: 'pending', sessionId: SESSION })
    await until(() => app.socket.find('approval.result') !== undefined, 'the observation')
    const observationResult: any = app.socket.sent.find(message => message.type === 'approval.result')
    app.socket.close()
    await vi.advanceTimersByTimeAsync(250)
    const newer = FakeSocket.instances[1]!
    await pair(newer, first.nextKey, 2)
    const command = { ...observationResult.result.approvals[0], protocolVersion: '2', commandId: 'stale', decision: 'allow' }
    app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 1,
      requestId: 'approval-1-2', operation: 'respond', sessionId: SESSION, command })
    await quiesce()
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    app.dispose()
  })
})

describe('renderer pairing in the client (mock only)', () => {
  it('opens the socket without any credential and publishes nothing before the Host proves the key', async () => {
    const app = boot()
    expect(app.socket.url).toBe('ws://127.0.0.1:27971/v1/renderer')
    expect(app.socket.protocols).toEqual(['vibecoding-v3'])
    app.socket.open()
    await until(() => app.socket.find('hello') !== undefined, 'hello')
    // Subscriptions and the heartbeat fire while the handshake is still open.
    app.sessions.notify()
    await vi.advanceTimersByTimeAsync(1_900)
    await quiesce()
    expect(app.socket.types()).toEqual(['hello'])
    expect(JSON.stringify(app.socket.sent)).not.toContain(app.key)
    app.dispose()
  })

  it('refuses to be driven by a program that merely listens on the companion port', async () => {
    const fixture = approvalFixture()
    const app = boot({ approvalServices: fixture.services })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    app.socket.open()
    await until(() => app.socket.find('hello') !== undefined, 'hello')
    const hello = app.socket.find('hello') as { rendererId: string; clientNonce: string }
    // It skips the proof and goes straight to "ready", a command and an approval request.
    app.socket.message({ type: 'ready', protocolVersion: '2', rendererId: hello.rendererId, generation: 1 })
    app.socket.message(draftCommand('injected'))
    app.socket.message({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId: hello.rendererId, generation: 1,
      requestId: 'approval-1-1', operation: 'pending', sessionId: SESSION })
    app.socket.message({ type: 'snapshot.request', protocolVersion: '2', rendererId: hello.rendererId, requestId: 'snapshot-1-1' })
    await vi.advanceTimersByTimeAsync(100)
    await quiesce()
    expect(app.socket.types()).toEqual(['hello'])
    expect(app.openSession).not.toHaveBeenCalled()
    // Then it answers the challenge with a proof made from a key it does not have.
    const serverNonce = randomToken()
    app.socket.message({ type: 'challenge', protocolVersion: '2', rendererId: hello.rendererId, serverNonce,
      serverProof: rendererMac.serverProof(randomToken(), hello.rendererId, hello.clientNonce, serverNonce) })
    await until(() => app.socket.readyState === 3, 'the client to hang up')
    expect(app.socket.types()).toEqual(['hello'])
    expect(errors.mock.calls.flat().join('\n')).toMatch(/could not prove the pairing key/u)
    expect(errors.mock.calls.flat().join('\n')).not.toContain(app.key)
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    app.dispose()
  })

  it('gives up on a socket that does not finish pairing within two seconds and retries with backoff', async () => {
    const app = boot()
    app.socket.open()
    await until(() => app.socket.find('hello') !== undefined, 'hello')
    // Something accepted the connection and then says nothing.
    await vi.advanceTimersByTimeAsync(1_999)
    expect(app.socket.readyState).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(app.socket.readyState).toBe(3)
    expect(FakeSocket.instances.length).toBe(1)
    await vi.advanceTimersByTimeAsync(250)
    expect(FakeSocket.instances.length).toBe(2)
    // The same after a challenge that is never followed by "ready".
    await challengeOnly(FakeSocket.instances[1]!, app.key)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(FakeSocket.instances[1]!.readyState).toBe(3)
    // A paired socket is not affected by the pairing deadline.
    await vi.advanceTimersByTimeAsync(500)
    const third = FakeSocket.instances[2]!
    await pair(third, app.key)
    await vi.advanceTimersByTimeAsync(4_000)
    await quiesce()
    expect(third.readyState).toBe(1)
    app.dispose()
  })

  it('rotates the key on every connection, falls back to the previous key until the Host confirms, and keeps the boot ticket as last resort', async () => {
    const app = boot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = await pair(app.socket, app.key)
    // The confirmation was lost with the connection: the renderer still holds both keys.
    app.socket.close()
    await vi.advanceTimersByTimeAsync(250)
    const second = FakeSocket.instances[1]!
    second.open()
    await until(() => second.find('hello') !== undefined, 'second hello')
    expect(second.find('hello')!.keyId).toBe(rendererMac.keyId(first.nextKey))
    // The Host does not know the derived key (another connection replaced it).
    second.message({ type: 'pairing.rejected', protocolVersion: '2', code: 'UNKNOWN_KEY' })
    // As in a browser: the message is handled before the close event that follows it.
    await quiesce()
    second.close()
    await vi.advanceTimersByTimeAsync(500)
    const third = FakeSocket.instances[2]!
    const resumed = await pair(third, app.key, 2)
    third.message({ type: 'rotation.confirmed', protocolVersion: '2', rendererId: resumed.rendererId })
    await quiesce()
    third.close()
    await vi.advanceTimersByTimeAsync(250)
    // Confirmed: the previous rotating key is gone. What remains is the newest key
    // and, after it, the boot ticket the Host takes only while nobody is paired.
    const expected = [resumed.nextKey, app.key, resumed.nextKey]
    for (const [offset, key] of expected.entries()) {
      const socket = FakeSocket.instances[3 + offset]!
      socket.open()
      await until(() => socket.find('hello') !== undefined, `hello ${offset}`)
      expect(socket.find('hello')!.keyId, `attempt ${offset}`).toBe(rendererMac.keyId(key))
      socket.message({ type: 'pairing.rejected', protocolVersion: '2', code: 'UNKNOWN_KEY' })
      await quiesce()
      socket.close()
      await vi.advanceTimersByTimeAsync(5_000)
    }
    app.dispose()
  })

  it('tells the user once when the Host accepts none of its keys and keeps the retry rate bounded', async () => {
    const app = boot()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (let index = 0; index < 6; index += 1) {
      const socket = FakeSocket.instances[index]!
      socket.open()
      await until(() => socket.find('hello') !== undefined, `hello ${index}`)
      socket.message({ type: 'pairing.rejected', protocolVersion: '2', code: index < 3 ? 'UNKNOWN_KEY' : 'RENDERER_ALREADY_PAIRED' })
      await quiesce()
      socket.close()
      // Refused attempts back off instead of reconnecting four times a second.
      await vi.advanceTimersByTimeAsync(Math.min(250 * 2 ** index, 5_000) - 1)
      expect(FakeSocket.instances.length).toBe(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeSocket.instances.length).toBe(index + 2)
    }
    const reports = errors.mock.calls.flat().map(String).filter((line) => /pairing keys|another renderer/u.test(line))
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/accepts none of this window's pairing keys; quit and reopen DeepSeek Harness Desktop/u)
    app.dispose()
  })

  it('explains a second window: another renderer is already paired', async () => {
    const app = boot()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    app.socket.open()
    await until(() => app.socket.find('hello') !== undefined, 'hello')
    app.socket.message({ type: 'pairing.rejected', protocolVersion: '2', code: 'RENDERER_ALREADY_PAIRED' })
    await quiesce()
    expect(errors.mock.calls.flat().join('\n')).toMatch(/another renderer is paired with the companion Host; this window connects when that one is gone/u)
    app.dispose()
  })

  it('removes the injected key from the page global as soon as it is read', () => {
    globals[DSH_COMPANION_BOOT_GLOBAL] = { port: 27_990, rendererToken: randomToken(), bootId: 'boot-1', ignored: true }
    const taken = resolveClientConfig()
    expect(taken).toMatchObject({ port: 27_990, bootId: 'boot-1' })
    expect(taken.rendererToken).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(false)
    expect(resolveClientConfig()).toEqual({})
  })

  it('clears the global even when the page is not the official Desktop', () => {
    const key = randomToken()
    globals[DSH_COMPANION_BOOT_GLOBAL] = { port: 27_971, rendererToken: key, bootId: 'boot-1' }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = boot({ origin: 'http://127.0.0.1:19387', config: {} })
    expect(app.socket).toBeUndefined()
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(false)
    expect(errors.mock.calls.flat().join('\n')).toMatch(/official DeepSeek Harness Desktop is required/u)
    expect(errors.mock.calls.flat().join('\n')).not.toContain(key)
  })

  it('hands the current keys to the next module instance on disposal, and removes them if none takes them', async () => {
    const injected = randomToken()
    globals[DSH_COMPANION_BOOT_GLOBAL] = { port: 27_980, rendererToken: injected, bootId: 'boot-9' }
    const app = boot({ config: {} })
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(false)
    expect(app.socket.url).toBe('ws://127.0.0.1:27980/v1/renderer')
    const first = await pair(app.socket, injected)
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(false)
    app.dispose()
    // Unconfirmed rotation: newest key first, the one before it as fallback.
    expect(globals[DSH_COMPANION_BOOT_GLOBAL]).toEqual({ port: 27_980, rendererToken: first.nextKey,
      rendererTokenFallback: injected, bootTicket: injected, bootId: 'boot-9' })

    // The reloaded module takes them within the handover window and removes them at once.
    const reloaded = boot({ config: {} })
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(false)
    const second = await pair(reloaded.socket, first.nextKey, 2)
    reloaded.socket.message({ type: 'rotation.confirmed', protocolVersion: '2', rendererId: second.rendererId })
    await quiesce()
    reloaded.dispose()
    expect(globals[DSH_COMPANION_BOOT_GLOBAL]).toEqual({ port: 27_980, rendererToken: second.nextKey,
      bootTicket: injected, bootId: 'boot-9' })
    // Nobody picks them up: after five seconds the global is gone again.
    await vi.advanceTimersByTimeAsync(4_999)
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(DSH_COMPANION_BOOT_GLOBAL in globals).toBe(false)

    // An instance that starts later, with nothing in the page, falls back to the
    // boot ticket of this page, which the Host accepts while no renderer is paired.
    const later = boot({ config: { port: 27_980 } })
    later.socket.open()
    await until(() => later.socket.find('hello') !== undefined, 'hello with the remembered ticket')
    expect(later.socket.find('hello')!.keyId).toBe(rendererMac.keyId(injected))
    later.dispose()
  })

  it('does not remove a newer bootstrap when the handover timer fires', async () => {
    const app = boot()
    await pair(app.socket, app.key)
    app.dispose()
    const fresh = { port: 27_971, rendererToken: randomToken(), bootId: 'boot-2' }
    globals[DSH_COMPANION_BOOT_GLOBAL] = fresh
    await vi.advanceTimersByTimeAsync(10_000)
    expect(globals[DSH_COMPANION_BOOT_GLOBAL]).toBe(fresh)
  })
})

describe('authenticated frames in the client (mock only)', () => {
  it('puts nothing but frames on the wire after the handshake, with increasing sequence numbers', async () => {
    const app = boot()
    await pair(app.socket, app.key)
    app.sessions.notify()
    await vi.advanceTimersByTimeAsync(25)
    await until(() => app.socket.sent.length === 6, 'a further snapshot')
    const frames = app.socket.raw.slice(2).map((text) => JSON.parse(text))
    expect(frames.map((frame) => frame.n)).toEqual([1, 2, 3, 4])
    for (const frame of frames) {
      expect(Object.keys(frame).sort()).toEqual(['body', 'mac', 'n', 'v'])
      expect(frame.mac).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    }
    // The handshake itself stays plain: hello and auth.
    expect(app.socket.raw.slice(0, 2).map((text) => JSON.parse(text).type)).toEqual(['hello', 'auth'])
    app.dispose()
  })

  it('a relay that passed the handshake along cannot inject a command or an approval request', async () => {
    const fixture = approvalFixture()
    const app = boot({ approvalServices: fixture.services })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rendererId } = await pair(app.socket, app.key)
    const before = app.socket.sent.length
    // It knows the message formats and the renderer id, but has no session key.
    app.socket.messageRaw(JSON.stringify({ type: 'approval.request', protocolVersion: '2', deadlineAt: Date.now() + 2_000, rendererId, generation: 1,
      requestId: 'approval-1-1', operation: 'pending', sessionId: SESSION }))
    await until(() => app.socket.readyState === 3, 'the client to drop the connection')
    app.socket.messageRaw(JSON.stringify(draftCommand('after-close')))
    await quiesce()
    expect(app.socket.sent.length).toBe(before)
    expect(app.openSession).not.toHaveBeenCalled()
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    expect(errors.mock.calls.flat().join('\n')).toMatch(/failed authentication; dropping the connection/u)
    app.dispose()
  })

  it('drops the connection on altered, replayed, reordered, wrong-key and wrong-direction frames', async () => {
    const forge = (host: HostTestSession, how: string): string => {
      const next = host.sent + 1
      const keys = host.keys
      const good = RendererTestSession.frame(keys.hostToRenderer, 'host-to-renderer', next, draftCommand('forged'))
      if (how === 'altered body') return good.replace('injected text', 'other text')
      if (how === 'replayed') return RendererTestSession.frame(keys.hostToRenderer, 'host-to-renderer', host.sent, { type: 'ready', protocolVersion: '2' })
      if (how === 'skipped sequence') return RendererTestSession.frame(keys.hostToRenderer, 'host-to-renderer', next + 1, draftCommand('forged'))
      if (how === 'renderer key') return RendererTestSession.frame(keys.rendererToHost, 'host-to-renderer', next, draftCommand('forged'))
      if (how === 'reflected') return RendererTestSession.frame(keys.rendererToHost, 'renderer-to-host', next, draftCommand('forged'))
      if (how === 'unknown key') return RendererTestSession.frame(Buffer.alloc(32, 9), 'host-to-renderer', next, draftCommand('forged'))
      if (how === 'not a frame') return 'not json'
      throw new Error(how)
    }
    for (const how of ['altered body', 'replayed', 'skipped sequence', 'renderer key', 'reflected', 'unknown key', 'not a frame']) {
      const app = boot()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { host } = await pair(app.socket, app.key)
      app.socket.messageRaw(forge(host, how))
      await until(() => app.socket.readyState === 3, `the client to drop the connection (${how})`)
      expect(app.openSession, how).not.toHaveBeenCalled()
      app.dispose()
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('its own frames reflected back are not accepted as Host frames', async () => {
    const app = boot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await pair(app.socket, app.key)
    // Sequence 2 of the client's direction, played back as if it came from the Host.
    app.socket.messageRaw(app.socket.raw[3]!)
    await until(() => app.socket.readyState === 3, 'the client to drop the connection')
    app.dispose()
  })

  it('does not accept a plain "ready" after a genuine challenge, so a relay never becomes the paired socket', async () => {
    const app = boot()
    const { rendererId } = await challengeOnly(app.socket, app.key)
    // The relay forwarded hello/challenge/auth and now speaks for itself.
    app.socket.messageRaw(JSON.stringify({ type: 'ready', protocolVersion: '2', rendererId, generation: 1 }))
    await until(() => app.socket.readyState === 3, 'the client to drop the connection')
    app.sessions.notify()
    await vi.advanceTimersByTimeAsync(25)
    await quiesce()
    expect(app.socket.types()).toEqual(['hello', 'auth'])
    app.dispose()
  })

  it('stays connected while the Host keeps sending frames and hangs up when it goes silent', async () => {
    const app = boot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rendererId } = await pair(app.socket, app.key)
    // Half a minute of nothing but the Host's sign of life every five seconds.
    for (let beat = 0; beat < 6; beat += 1) {
      await vi.advanceTimersByTimeAsync(5_000)
      app.socket.message({ type: 'ping', protocolVersion: '2', rendererId })
      await quiesce()
    }
    expect(app.socket.readyState).toBe(1)
    expect(FakeSocket.instances.length).toBe(1)
    // The socket stays open, but nothing authenticated arrives any more: whatever
    // is on the other end is not the Host.
    await vi.advanceTimersByTimeAsync(14_000)
    expect(app.socket.readyState).toBe(1)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(app.socket.readyState).toBe(3)
    await vi.advanceTimersByTimeAsync(250)
    expect(FakeSocket.instances.length).toBe(2)
    app.dispose()
  })

  it('does not count unauthenticated traffic as a sign of life', async () => {
    const app = boot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rendererId } = await pair(app.socket, app.key)
    await vi.advanceTimersByTimeAsync(14_000)
    // A "ping" that is not a frame ends the connection instead of extending it.
    app.socket.messageRaw(JSON.stringify({ type: 'ping', protocolVersion: '2', rendererId }))
    await until(() => app.socket.readyState === 3, 'the client to drop the connection')
    app.dispose()
  })

  it('reconnects after giving up even when the other end never completes the close', async () => {
    const app = boot()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await pair(app.socket, app.key)
    app.socket.holdClose = true
    await vi.advanceTimersByTimeAsync(20_000)
    // Asked to close, still not closed, and no longer listened to.
    expect(app.socket.readyState).toBe(2)
    const before = app.socket.sent.length
    app.socket.message(draftCommand('held'))
    await quiesce()
    expect(app.openSession).not.toHaveBeenCalled()
    expect(app.socket.sent.length).toBe(before)
    expect(FakeSocket.instances.length).toBe(1)
    await vi.advanceTimersByTimeAsync(3_000 + 250)
    expect(FakeSocket.instances.length).toBe(2)
    // The late close event of the old socket does not start a second reconnect.
    app.socket.dispatchEvent(new Event('close'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(FakeSocket.instances.length).toBeLessThanOrEqual(3)
    app.dispose()
  })

  it('refuses approval requests that are late, undated or dated further ahead than the Host ever waits', async () => {
    const fixture = approvalFixture()
    const app = boot({ approvalServices: fixture.services })
    const { rendererId, host } = await pair(app.socket, app.key)
    const request = (requestId: string, extra: Record<string, unknown>) => ({ type: 'approval.request', protocolVersion: '2',
      rendererId, generation: 1, requestId, sessionId: SESSION, ...extra })
    const answers = () => app.socket.sent.filter((message) => message.type === 'approval.result')
      .map((message: any) => [message.requestId, message.result.status, message.result.error?.code ?? null])
    app.socket.message(request('approval-1-1', { operation: 'pending', deadlineAt: Date.now() + 2_000 }))
    await until(() => answers().length === 1, 'the observation')
    const observation = (app.socket.find('approval.result') as any).result.approvals[0]
    const command = { ...observation, protocolVersion: '2', commandId: 'choice', decision: 'allow' }

    // A genuine frame that was held back on the way: made in time, delivered after the Host stopped waiting.
    const held = host.seal(request('approval-1-2', { operation: 'respond', command, deadlineAt: Date.now() + 2_000 }))
    await vi.advanceTimersByTimeAsync(2_000)
    app.socket.messageRaw(held)
    // No deadline, one further ahead than the Host ever grants, and one that is not a number.
    app.socket.message(request('approval-1-3', { operation: 'respond', command }))
    app.socket.message(request('approval-1-4', { operation: 'respond', command, deadlineAt: Date.now() + 60_000 }))
    app.socket.message(request('approval-1-5', { operation: 'respond', command, deadlineAt: String(Date.now() + 1_000) }))
    app.socket.message(request('approval-1-6', { operation: 'pending', deadlineAt: Date.now() - 1 }))
    await until(() => answers().length === 6, 'five refusals')
    expect(answers().slice(1)).toEqual(['approval-1-2', 'approval-1-3', 'approval-1-4', 'approval-1-5', 'approval-1-6']
      .map((requestId) => [requestId, 'unavailable', 'APPROVAL_REQUEST_EXPIRED']))
    expect(fixture.pending.answer).not.toHaveBeenCalled()
    expect(app.socket.readyState).toBe(1)

    // In time, the same decision is carried out, once.
    app.socket.message(request('approval-1-7', { operation: 'respond', command, deadlineAt: Date.now() + 2_000 }))
    await until(() => answers().length === 7, 'the decision receipt')
    expect(answers().at(-1)).toEqual(['approval-1-7', 'ok', null])
    expect(fixture.pending.answer).toHaveBeenCalledExactlyOnceWith('allowed-once')
    app.dispose()
  })

  it('handles frames in the order they arrive', async () => {
    const fixture = approvalFixture()
    const app = boot({ approvalServices: fixture.services })
    const { rendererId } = await pair(app.socket, app.key)
    for (let index = 1; index <= 5; index += 1) {
      app.socket.message({ type: 'snapshot.request', protocolVersion: '2', rendererId, requestId: `snapshot-1-${index}` })
    }
    await until(() => app.socket.sent.filter((message) => typeof message.requestId === 'string').length === 5, 'five answers')
    expect(app.socket.sent.filter((message) => typeof message.requestId === 'string').map((message) => message.requestId))
      .toEqual([1, 2, 3, 4, 5].map((index) => `snapshot-1-${index}`))
    expect(app.socket.readyState).toBe(1)
    app.dispose()
  })
})
