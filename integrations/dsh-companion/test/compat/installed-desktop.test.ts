import { existsSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import semver from 'semver'
import { describe, expect, it } from 'vitest'
import { DshPendingApprovalExecutor, DshPendingQuestionExecutor, KNOWN_COMPOSER_PHASES, inject,
  questionShapeKnown, resolveClientConfig } from '../../src/client.js'
import { approvalFixture, SESSION } from '../fixtures/approval-fixture.js'
import { defaultQuestions, questionFixture } from '../fixtures/question-fixture.js'

// `pnpm run compat` only: checks the DSH Desktop installed on THIS machine. It reads
// immutable packaged code; it never loads the Desktop bundle, plugin apply, Remote
// events, or model calls. Scope: the runtime version is inside engines.dsh, the shipped
// approval and question values still behave as the adapter expects, and the packaged
// session-status / composer code still carries the names the adapter relies on. It does
// NOT run the composer state machine; that is guarded at execution time instead.
const asar = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar')

async function archiveEntry(path: string): Promise<string> {
  const file = await open(asar, 'r')
  try {
    const prefix = Buffer.alloc(8); await file.read(prefix, 0, 8, 0)
    const size = prefix.readUInt32LE(4)
    if (size < 8 || size > 64 * 1024 * 1024) throw Error('invalid asar header')
    const header = Buffer.alloc(size); await file.read(header, 0, size, 8)
    let entry = JSON.parse(header.subarray(8, 8 + header.readUInt32LE(4)).toString())
    for (const part of path.split('/')) entry = entry?.files?.[part]
    if (!entry || entry.unpacked || Number(entry.size) > 1_000_000) throw Error(`EXTRACTION_FAILED: ${path}`)
    const content = Buffer.alloc(Number(entry.size))
    await file.read(content, 0, content.length, 8 + size + Number(entry.offset))
    return content.toString()
  } finally { await file.close() }
}

// Cut a declaration by brace balance so formatting or minification does not matter.
function balancedFrom(source: string, markers: readonly string[]): string | undefined {
  for (const marker of markers) {
    const start = source.indexOf(marker)
    if (start < 0) continue
    let depth = 0
    for (let index = source.indexOf('{', start); index >= 0 && index < source.length; index++) {
      if (source[index] === '{') depth++
      else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1)
    }
  }
  return undefined
}

async function officialClass(): Promise<any> {
  const source = await archiveEntry('dsh/node_modules/@deepseek-ai/dsh-client-ui-approval/lib/client.js')
  const declaration = balancedFrom(source, ['var PendingApproval=class{', 'var PendingApproval = class {'])
  const settle = balancedFrom(source, ['function settlePendingComposer('])
  // A packaging change, not a behaviour verdict: report it distinctly.
  if (!declaration || !settle) throw Error('EXTRACTION_FAILED: shipped PendingApproval implementation not found')
  return runInNewContext(`let nextApprovalKey = 0; ${settle}; ${declaration}; PendingApproval`, { Promise, Error })
}

/** Shipped PendingQuestion plus its waterfall channel factory: the helpers before the class are one block. */
async function officialQuestion(): Promise<{ PendingQuestion: any; createWaterfallRequest: any }> {
  const source = await archiveEntry('dsh/node_modules/@deepseek-ai/dsh-client-ui-user-questions/lib/client.js')
  const start = source.indexOf('function settlePendingComposer(')
  const declaration = balancedFrom(source, ['var PendingQuestion=class PendingQuestion{', 'var PendingQuestion = class PendingQuestion {'])
  const end = declaration === undefined ? -1 : source.indexOf(declaration) + declaration.length
  if (start < 0 || end < start || !source.slice(start, end).includes('function createWaterfallRequest(')) {
    throw Error('EXTRACTION_FAILED: shipped PendingQuestion implementation not found')
  }
  return runInNewContext(`${source.slice(start, end)}; ({ PendingQuestion, createWaterfallRequest })`,
    { Promise, Error, Array, Uint8Array, Symbol, Set, Map, Date, Math, setInterval, clearInterval, globalThis: { crypto } })
}

describe('installed DSH Desktop compatibility (compat only)', () => {
  it('finds the installed Desktop archive', () => {
    expect(existsSync(asar), `DSH Desktop archive not found at ${asar}`).toBe(true)
  })

  it('runs a DSH version inside engines.dsh, with every package the adapter reads on that version', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
    const runtime = JSON.parse(await archiveEntry('dsh/node_modules/@deepseek-ai/dsh/package.json')).version
    console.info(`compat: installed DSH ${runtime}; engines.dsh ${manifest.engines.dsh}`)
    expect(semver.satisfies(runtime, manifest.engines.dsh, { includePrerelease: true })).toBe(true)
    for (const name of ['dsh-client-ui-approval', 'dsh-user-approval', 'dsh-client-ui-user-questions',
      'dsh-client-ui-session', 'dsh-client-ui-session-status', 'dsh-client-ui-conversation']) {
      expect(JSON.parse(await archiveEntry(`dsh/node_modules/@deepseek-ai/${name}/package.json`)).version).toBe(runtime)
    }
  })

  it('provides sessionStatus as the injected uiSession:sessionStatus service with a public read mark', async () => {
    const compiled = await archiveEntry('dsh/node_modules/@deepseek-ai/dsh-client-ui-session-status/lib/client.js')
    expect(compiled).toContain('super(ctx,`uiSession:sessionStatus`)')
    expect(compiled).toMatch(/async mark\(sessionId,unread\)\{await this\.reading\.mark\(sessionId,unread\)\}/u)
    expect(compiled).toContain('this.readingReady={getSnapshot:')
    expect(compiled).toContain('completionUnread:unread')
    expect(inject).toContain('uiSession:sessionStatus')
  })

  it('reads port and token from the bootstrap global when apply receives the shipped synced-configuration object', async () => {
    const source = await archiveEntry('dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/client.js')
    const start = source.indexOf('function notifySubscribers(')
    const declaration = balancedFrom(source, ['var SyncedConfigEntry=class{', 'var SyncedConfigEntry = class {'])
    const end = declaration === undefined ? -1 : source.indexOf(declaration) + declaration.length
    if (start < 0 || end < start) throw Error('EXTRACTION_FAILED: shipped SyncedConfigEntry not found')
    const SyncedConfigEntry = runInNewContext(`${source.slice(start, end)}; SyncedConfigEntry`,
      { structuredClone, Proxy, Object, Set, Map, Reflect, Array, console })
    const activation = new SyncedConfigEntry({}).activate()
    // The shipped Proxy answers every field with a reference object, never undefined.
    expect(typeof activation.port).toBe('object')
    const global = globalThis as Record<string, unknown>
    global.__VIBECODING_DSH_COMPANION__ = { port: 27971, rendererToken: 't'.repeat(43), bootId: 'boot-1' }
    try {
      expect(resolveClientConfig(activation)).toEqual({ port: 27971, rendererToken: 't'.repeat(43), bootId: 'boot-1' })
    } finally { delete global.__VIBECODING_DSH_COMPANION__ }
  })

  it('still publishes the composer hooks and only the phases the executor knows', async () => {
    const compiled = await archiveEntry('dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js')
    expect(compiled).toContain('ctx.uiSession.provide({hooks:[`conversation`,`input`],props:[`inputActions`]')
    const machine = balancedFrom(compiled, ['var SubmitMachine=class{'])
    if (!machine) throw Error('EXTRACTION_FAILED: shipped SubmitMachine not found')
    // Every value assigned to `phase`, including both arms of a conditional assignment.
    const phases = new Set([...machine.matchAll(/\bphase=(?!=)([^;,}]*)/gu)]
      .flatMap(match => [...match[1]!.matchAll(/`([a-z-]+)`/gu)].map(literal => literal[1]!)))
    expect([...phases].sort()).toEqual([...KNOWN_COMPOSER_PHASES].sort())
  })

  it('accepts and answers the shipped pending question exactly once', async () => {
    const { PendingQuestion, createWaterfallRequest } = await officialQuestion()
    const pending = new PendingQuestion(SESSION, defaultQuestions(), 'call_1')
    expect(questionShapeKnown(pending), `own keys: ${Object.keys(pending).join(',')}`).toBe(true)
    const request = createWaterfallRequest(undefined, undefined, (channel: unknown) => pending.detachWaterfall(channel))
    pending.attachWaterfall(request.channel)
    const fixture = questionFixture()
    fixture.statuses.set(SESSION, { running: true, pendingInteraction: pending, completionUnread: false })
    const executor = new DshPendingQuestionExecutor(fixture.services, 'renderer-1', 1)
    const observed = executor.observe(SESSION)
    expect(observed.status, JSON.stringify(observed)).toBe('ok')
    const { kind: _kind, answerable, questions: _questions, ...identity } = observed.questions![0]!
    expect(answerable).toBe(true)
    const answers = [{ id: 'q1', selected: ['A (Recommended)'] }, { id: 'q2', selected: ['Windows', 'Linux'] }]
    const command = { ...identity, protocolVersion: '2' as const, commandId: 'answer-1', answers }
    expect((await executor.respond(command)).status).toBe('ok')
    expect(await request.result).toEqual({ answers })
    expect(pending.snapshot().channel).toBe('none')
    expect((await executor.respond(command)).status).not.toBe('ok')
  })

  it('keeps allowed-once as the only grant the Host recognises', async () => {
    const host = await archiveEntry('dsh/node_modules/@deepseek-ai/dsh-user-approval/lib/index.js')
    for (const literal of ['"allowed-once"', '"rejected"', '"approval/request"']) expect(host).toContain(literal)
  })

  for (const [decision, outcome] of [['allow', 'allowed-once'], ['deny', 'rejected']] as const) {
    it(`settles the shipped pending value as ${outcome}, once`, async () => {
      const Pending = await officialClass()
      const pending = new Pending(SESSION, { toolName: 'shell', callId: 'call-1', reason: 'exact permission' })
      const fixture = approvalFixture()
      fixture.statuses.set(SESSION, { pendingInteraction: pending })
      const executor = new DshPendingApprovalExecutor(fixture.services, 'renderer-1', 1)
      const result = executor.observe(SESSION)
      expect(result.status, 'shipped approval value has a shape the adapter refuses').toBe('ok')
      const command = { ...result.approvals![0]!, protocolVersion: '2' as const, commandId: 'choice', decision }
      expect((await executor.respond(command)).status).toBe('ok')
      expect(await pending.result).toBe(outcome)
      expect(pending.answerable).toBe(false)
      expect((await executor.respond(command)).status).not.toBe('ok')
      await expect(pending.answer(outcome)).rejects.toThrow('already settled')
    })
  }

  it('makes the shipped pending value unanswerable on request-signal cancellation', async () => {
    const Pending = await officialClass()
    const controller = new AbortController()
    const pending = new Pending(SESSION, { toolName: 'shell', callId: 'call-1', signal: controller.signal })
    const completion = pending.result.catch((error: unknown) => error)
    const fixture = approvalFixture()
    fixture.statuses.set(SESSION, { pendingInteraction: pending })
    const command = fixture.command()
    controller.abort(Error('withdrawn'))
    await completion
    expect(pending.answerable).toBe(false)
    expect((await fixture.executor.respond(command)).status).not.toBe('ok')
  })
})
