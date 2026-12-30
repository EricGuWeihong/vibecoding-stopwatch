import { createHash, randomBytes, randomUUID, webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createCompanionServer } from '../src/server.js'
import { RendererRelayTransport } from '../src/transport.js'
import { DshCompanionClient } from '../../../bridge/src/providers/dsh/companion-client.ts'
import { DshDesktopAdapter } from '../../../bridge/src/providers/dsh/desktop-adapter.ts'
import { discoverDshProviderSessions } from '../../../bridge/src/providers/dsh/provider-discovery.ts'
import { InMemoryVoicePcmSink, WifiVoiceSessionRouter } from '../../../bridge/src/voice/wifi-voice-session.ts'
import { WatchExchangeService } from '../../../bridge/src/service/watch-exchange-service.ts'
import { createBridgeEnvelope, decodeBridgeEnvelope, encodeBridgeEnvelope } from '../../../bridge/src/protocol/bridge-envelope.ts'
import { projectWatchDataSnapshot } from '../../../bridge/src/ui/watch-data-snapshot.ts'
import { RuntimeCommandRouter } from '../../../bridge/src/runtime/command-router.ts'

const SESSION = '5e551011-0000-4000-8000-000000000001'
const OTHER = '5e551012-0000-4000-8000-000000000002'
const HOST = 'offline-fixture-host'
const WATCH = 'offline-fixture-watch'
const APP = 'win32-window:123:456:DeepSeek Harness.exe'
const TARGET = { hostId: HOST, provider: 'dsh' as const, sessionId: SESSION, leaseEpoch: 7 }
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

function observable<T>(initial: T) {
  let state = initial
  const listeners = new Set<() => void>()
  return { getSnapshot: () => state,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    set: (value: T) => { state = value; for (const fn of listeners) fn() } }
}

async function fixture(withRuntimePreparation = false) {
  const token = randomBytes(32).toString('base64url')
  const transport = new RendererRelayTransport()
  // What the Host injects into the Desktop index: the renderer boot ticket.
  const rendererToken = transport.pairing.bootTicket
  const server = createCompanionServer({ port: 0, token, transport, maxRequestBytes: 16384,
    maxDraftChars: 8192, replayTtlMs: 60000, maxReplayEntries: 128 })
  const address = await server.listen()
  const sockets: WebSocket[] = []
  const appCalls: string[] = []
  let foreground = 'Claude.exe'
  let navigationDelay = 0
  const drafts = new Map<string, string>([[SESSION, ''], [OTHER, 'untouched other draft']])
  const submits: Array<{ sessionId: string; text: string }> = []
  const current = observable<any>(null)
  const bindings = new Map<string, any>()
  for (const sessionId of [SESSION, OTHER]) {
    const scoped = { conversation: { input: { for: (scope: unknown) => {
      expect(scope).toBe(scoped)
      return { focus: () => { appCalls.push(`composer:${sessionId}`) } }
    } } } }
    bindings.set(sessionId, { key: sessionId, ctx: scoped,
      hooks: { input: { getSnapshot: () => ({ draft: drafts.get(sessionId), phase: 'plain' }) } },
      props: { sessionId, inputActions: {
        setDraft: (text: string) => { appCalls.push(`draft:${sessionId}`); drafts.set(sessionId, text) },
        submit: () => { submits.push({ sessionId, text: drafts.get(sessionId)! }); drafts.set(sessionId, '') },
      } } })
  }
  const catalog = observable<any>({ phase: 'ready', ids: [SESSION, OTHER], byId: {
    [SESSION]: { id: SESSION, displayTitle: '官方适配测试', blank: false, running: false, updatedAt: Date.now() },
    [OTHER]: { id: OTHER, displayTitle: '保留的其他任务', blank: false, running: false, updatedAt: Date.now() - 1 },
  } })
  const workspaces = observable<any>({ phase: 'ready', state: 'idle', archivedSessionIds: [] })
  const status = observable(new Map())
  current.set(bindings.get(OTHER))
  class BrowserSocket extends WebSocket {
    constructor(url: string, protocols: string[]) {
      super(url, protocols, { origin: 'dsh-app://app' })
      sockets.push(this)
    }
  }
  let module: any
  const source = await readFile('lib/client.js', 'utf8')
  runInNewContext(source, { window: { __ModuleLoader__: { load: (registration: any) => {
    module = registration.factory(() => { throw new Error('unexpected browser Node import') })
  } } }, location: { origin: 'dsh-app://app' }, dshDesktop: { protocolVersion: 1 },
    WebSocket: BrowserSocket, crypto: webcrypto, TextEncoder, console,
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController })
  let disposeClient = () => {}
  module.apply({ uiWorkspace: { openSession: (sessionId: string) => {
    appCalls.push(`navigate:${sessionId}`)
    if (navigationDelay > 0) setTimeout(() => current.set(bindings.get(sessionId)), navigationDelay)
    else current.set(bindings.get(sessionId))
  } }, uiSession: { adapter: { current }, sessionStatus: status }, sessions: { list: catalog },
    workspaces: { list: workspaces }, provide: () => {}, effect: (effect: () => () => void) => { disposeClient = effect() } },
    { port: address.port, rendererToken })
  cleanup.push(async () => { disposeClient(); for (const socket of sockets) socket.terminate(); await server.close() })
  const client = new DshCompanionClient({ port: address.port, token, timeoutMs: 1000 })
  await expect.poll(() => transport.sessionSnapshot?.ready).toBe(true)
  const adapter = new DshDesktopAdapter(client, { activate: async target => {
    appCalls.push(`foreground:${target}`)
    foreground = target === 'provider:dsh' ? APP : target
    return { bundleId: foreground }
  } })
  // Reset/Send name the dictation whose draft they act on, as the Watch firmware does.
  let lastVoice: string | undefined
  const submitText = adapter.submitText.bind(adapter)
  ;(adapter as any).submitText = async (sessionId: string, text: string, context?: { voiceSessionId: string }) => {
    if (context) lastVoice = context.voiceSessionId
    return submitText(sessionId, text, context as never)
  }
  const voiceReview = { rawText: '测试 DeepSeek。', refinedText: '测试 DeepSeek。', dictionaryMatches: [] }
  const router = new WifiVoiceSessionRouter({ localHostId: HOST, controllerWatchSessionId: WATCH,
    controllerLeaseEpoch: 7, getSessions: () => [{ ...TARGET, ownership: 'observed', connectivity: 'online',
      execution: 'idle', outcome: 'none', attention: 'none', delivery: 'draft', updatedAt: new Date().toISOString() }],
    createSink: () => new InMemoryVoicePcmSink(voiceReview), promptAdapters: [adapter],
    ...(withRuntimePreparation ? { prepareConversation: async (_provider: string, conversationId?: string) => {
      // The runtime selects its newest discovered task when no exact ID arrives.
      const chosen = conversationId ?? OTHER
      const result = await adapter.focus({ ...TARGET, sessionId: chosen } as never)
      return result.status === 'focused'
    } } : {}) })
  const auth = new Uint8Array(32).fill(44)
  const commands = new RuntimeCommandRouter({ localHostId: HOST, controllerWatchSessionId: WATCH,
    controllerLeaseEpoch: 7, focusAdapters: [adapter], desktopInput: adapter,
    getSessions: () => [{ ...TARGET, ownership: 'observed', connectivity: 'online',
      execution: 'idle', outcome: 'none', attention: 'none', delivery: 'draft', updatedAt: new Date().toISOString() }] })
  const service = new WatchExchangeService({ resolveAuthKey: () => auth,
    loadSnapshot: async () => { const discovered = await discoverDshProviderSessions(HOST, { companion: client });
      return projectWatchDataSnapshot({ generatedAt: new Date().toISOString(),
        sessions: discovered.sessions, tasks: discovered.tasks }) },
    handleVoice: (type, payload, context) => router.handle(type, payload, context),
    handleCommand: (command, context) => commands.handle(command, context) })
  let sequence = 0
  let sessionNonce: string | undefined
  // Protocol 2: a Watch opens a session with hello, then binds every request to its nonce.
  const send = async (messageType: any, payload: unknown, nonce?: string) => {
    sequence++
    const request = encodeBridgeEnvelope(createBridgeEnvelope({ messageType, requestId: `offline-${sequence}`,
      sessionId: WATCH, ...(nonce ? { sessionNonce: nonce } : {}), sequence, leaseEpoch: 91,
      timestamp: new Date().toISOString(), payload }, auth))
    return decodeBridgeEnvelope(await service.exchange(request), auth).payload as any
  }
  const exchange = async (messageType: any, payload: unknown) => {
    sessionNonce ??= (await send('hello', { watchNonce: randomBytes(16).toString('base64url') })).sessionNonce
    return send(messageType, payload, sessionNonce)
  }
  const followUp = (action: 'desktop.input.clear' | 'desktop.input.submit', id = randomUUID(), target = TARGET) =>
    ({ protocolVersion: '0.1.0-m0', commandId: id, createdAt: new Date().toISOString(), action, target,
      ...(lastVoice ? { voiceSessionId: lastVoice } : {}) }) as any
  return { client, adapter, transport, current, catalog, workspaces, drafts, submits, appCalls, bindings, sockets,
    foreground: () => foreground, changePcFocus: () => { foreground = 'Claude.exe' },
    delayNavigation: (ms: number) => { navigationDelay = ms }, exchange, followUp }
}

describe('Built browser artifact + authenticated Bridge + simulated Watch', () => {
  it('routes signed Watch focus/Reset/Send and replays Send without executing it twice', async () => {
    const app = await fixture()
    const focus = { ...app.followUp('desktop.input.clear', 'focus-from-watch'), action: 'desktop.session.focus',
      source: 'task', sourceId: `dsh:${SESSION}` }
    expect((await app.exchange('command', focus)).status).toBe('accepted')
    expect(app.current.getSnapshot().key).toBe(SESSION)
    await app.adapter.submitText(SESSION, 'Reset this draft', { voiceSessionId: randomUUID(), target: TARGET })
    expect((await app.exchange('command', app.followUp('desktop.input.clear'))).status).toBe('accepted')
    expect(app.drafts.get(SESSION)).toBe('')
    await app.adapter.submitText(SESSION, 'Send exactly once', { voiceSessionId: randomUUID(), target: TARGET })
    const send = app.followUp('desktop.input.submit', 'one-signed-send')
    expect((await app.exchange('command', send)).status).toBe('accepted')
    expect((await app.exchange('command', send)).status).toBe('accepted')
    expect(app.submits).toEqual([{ sessionId: SESSION, text: 'Send exactly once' }])
    const changed = { ...send, target: { ...TARGET, sessionId: OTHER } }
    expect(await app.exchange('command', changed)).toMatchObject({ status: 'rejected', reason: 'invalid_command' })
    expect(app.submits.length).toBe(1)
    expect(app.drafts.get(OTHER)).toBe('untouched other draft')
  })

  it('recording preparation passes the selected DSH session to the runtime instead of choosing its newest task', async () => {
    const app = await fixture(true)
    const voiceSessionId = randomUUID()
    expect((await app.exchange('voice.start', { type: 'voice.start', voiceSessionId, target: TARGET,
      format: 'pcm_s16le', sampleRate: 16000, channels: 1 })).status).toBe('recording')
    await expect.poll(() => app.appCalls.some(call => call.startsWith('composer:'))).toBe(true)
    expect(app.current.getSnapshot().key).toBe(SESSION)
  })

  it('lost Send receipt is replayed through the real companion without submitting the next manually edited draft', async () => {
    const app = await fixture()
    let loseReply = true
    const retryAdapter = new DshDesktopAdapter({ execute: async command => {
      const result = await app.client.execute(command)
      if (command.operation === 'submit' && loseReply) { loseReply = false; throw new Error('simulated lost HTTP receipt') }
      return result
    } })
    const voice = randomUUID()
    await retryAdapter.submitText(SESSION, 'send once', { voiceSessionId: voice, target: TARGET })
    const send = { ...app.followUp('desktop.input.submit', 'same-watch-command'), voiceSessionId: voice }
    await expect(retryAdapter.submit(send)).rejects.toThrow(/lost HTTP/)
    app.drafts.set(SESSION, 'new manually entered text')
    await retryAdapter.submit(send)
    expect(app.submits).toEqual([{ sessionId: SESSION, text: 'send once' }])
    expect(app.drafts.get(SESSION)).toBe('new manually entered text')
  })

  it('publishes the official live catalog, including ordinary forks before their first message', async () => {
    const app = await fixture()
    const snapshot = await app.exchange('snapshot.request', {})
    expect(snapshot.tasks.some((task: any) => task.sessionId === SESSION)).toBe(true)
    const fork = '523e4567-e89b-42d3-a456-426614174000'
    const state = app.catalog.getSnapshot()
    app.catalog.set({ ...state, ids: [...state.ids, fork], byId: { ...state.byId, [fork]: {
      id: fork, displayTitle: '刚创建的分支', blank: false, running: false, updatedAt: Date.now(),
    } } })
    await expect.poll(async () => (await app.client.sessions()).sessions.some(row => row.sessionId === fork)).toBe(true)
    app.workspaces.set({ ...app.workspaces.getSnapshot(), archivedSessionIds: [fork] })
    await expect.poll(async () => (await app.client.sessions()).sessions.some(row => row.sessionId === fork)).toBe(false)
  })

  it('prepares at voice.start, rechecks after PC focus changes and delivers Unicode only to the selected composer', async () => {
    const app = await fixture()
    const voiceSessionId = randomUUID()
    const start = { type: 'voice.start', voiceSessionId, target: TARGET,
      format: 'pcm_s16le', sampleRate: 16000, channels: 1 }
    expect((await app.exchange('voice.start', start)).status).toBe('recording')
    await expect.poll(() => app.current.getSnapshot()?.key).toBe(SESSION)
    expect(app.foreground()).toBe(APP)
    expect(app.drafts.get(SESSION)).toBe('')
    app.changePcFocus()
    const pcm = Buffer.alloc(8000, 3)
    await app.exchange('voice.chunk', { type: 'voice.chunk', voiceSessionId, sequence: 0, pcmBase64: pcm.toString('base64') })
    await app.exchange('voice.finish', { type: 'voice.finish', voiceSessionId, totalChunks: 1, totalBytes: pcm.length,
      audioSha256: createHash('sha256').update(pcm).digest('hex') })
    await expect.poll(async () => (await app.exchange('voice.status', { type: 'voice.status', voiceSessionId })).status).toBe('completed')
    expect((await app.exchange('voice.submit', { type: 'voice.submit', voiceSessionId, target: TARGET })).status).toBe('submitted')
    expect(app.foreground()).toBe(APP)
    expect(app.drafts.get(SESSION)).toBe('测试 DeepSeek。')
    expect(app.drafts.get(OTHER)).toBe('untouched other draft')
    expect(app.submits).toEqual([])
    await expect(app.adapter.clear(app.followUp('desktop.input.clear', 'wrong-host', { ...TARGET, hostId: 'another-host' }))).rejects.toThrow(/does not match/)
    await app.adapter.clear(app.followUp('desktop.input.clear'))
    expect(app.drafts.get(SESSION)).toBe('')
    await expect(app.adapter.submit(app.followUp('desktop.input.submit'))).rejects.toThrow(/does not match/)
  })

  it('waits for delayed exact task navigation, skips redundant navigation and sends exactly once', async () => {
    const app = await fixture()
    app.delayNavigation(80)
    await app.adapter.submitText(SESSION, '中文 😀\nUTF-8 draft', { voiceSessionId: randomUUID(), target: TARGET })
    expect(app.current.getSnapshot().key).toBe(SESSION)
    expect(app.drafts.get(SESSION)).toBe('中文 😀\nUTF-8 draft')
    expect(app.appCalls.filter(call => call.startsWith('navigate:'))).toEqual([`navigate:${SESSION}`])
    await app.adapter.submit(app.followUp('desktop.input.submit'))
    expect(app.submits).toEqual([{ sessionId: SESSION, text: '中文 😀\nUTF-8 draft' }])
    await expect(app.adapter.submit(app.followUp('desktop.input.submit'))).rejects.toThrow(/does not match/)
    expect(app.submits.length).toBe(1)
  })

  it('pairs the built client with the Host once and reconnects with a rotated key, never the boot ticket', async () => {
    const app = await fixture()
    await expect.poll(() => app.transport.pairing.bootTicketCurrent).toBe(false)
    expect(app.sockets[0]!.protocol).toBe('vibecoding-v3')
    app.sockets[0]!.terminate()
    await expect.poll(() => app.transport.rendererConnected).toBe(false)
    // The built client reconnects by itself with the key it derived.
    await expect.poll(() => app.transport.rendererConnected, { timeout: 5_000 }).toBe(true)
    await expect.poll(async () => (await app.client.sessions()).sessions.length, { timeout: 5_000 }).toBe(2)
    expect(app.sockets.length).toBe(2)
    await app.adapter.submitText(SESSION, 'after reconnect', { voiceSessionId: randomUUID(), target: TARGET })
    expect(app.drafts.get(SESSION)).toBe('after reconnect')
  })

  it('fails closed on a disconnected renderer rather than returning historical tasks or writing', async () => {
    const app = await fixture()
    app.sockets[0]!.terminate()
    await expect.poll(() => app.transport.rendererConnected).toBe(false)
    expect((await discoverDshProviderSessions(HOST, { companion: app.client })).tasks).toEqual([])
    await expect(app.adapter.submitText(SESSION, 'must not be delivered', { voiceSessionId: randomUUID(), target: TARGET })).rejects.toThrow()
    expect(app.drafts.get(SESSION)).toBe('')
    expect(app.drafts.get(OTHER)).toBe('untouched other draft')
  })
})
