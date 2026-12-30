import { afterEach, describe, expect, it } from 'vitest'
import { DshPendingQuestionExecutor } from '../src/client.js'
import { createCompanionServer } from '../src/server.js'
import { RendererRelayTransport } from '../src/transport.js'
import { QUESTIONS_PATH, QUESTION_RESPONSE_PATH, type QuestionResponseCommand } from '../src/protocol.js'
import { questionFixture, SESSION, OTHER } from './fixtures/question-fixture.js'
import { decodeMessage, pairRenderer, randomToken, signedFetch } from './fixtures/auth-client.js'

const TOKEN = randomToken()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

async function mockDesktop(questions?: any[]) {
  const fixture = questionFixture(questions)
  // Questions do not depend on the approvals setting; it stays at its default (off).
  const transport = new RendererRelayTransport()
  const server = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16_384,
    maxDraftChars: 8_192, replayTtlMs: 60_000, maxReplayEntries: 16, transport })
  const address = await server.listen()
  const base = `http://127.0.0.1:${address.port}`
  const paired = await pairRenderer(address.port, transport.pairing.bootTicket)
  const socket = paired.socket
  const executor = new DshPendingQuestionExecutor(fixture.services, 'renderer-1', paired.generation)
  let hold = false
  let tamper: ((result: any) => any) | undefined
  let requests = 0
  socket.on('message', async data => {
    const message: any = decodeMessage(socket, data)
    if (message.type === 'question.request') {
      requests++
      if (hold) return
      const result = message.operation === 'pending' ? executor.observe(message.sessionId) : await executor.respond(message.command)
      socket.send(JSON.stringify({ type: 'question.result', protocolVersion: '2', rendererId: 'renderer-1',
        generation: message.generation, requestId: message.requestId, result: tamper ? tamper(result) : result }))
    }
  })
  const get = (sessionId = SESSION, signWith = TOKEN, origin?: string) => signedFetch(base, TOKEN,
    `${QUESTIONS_PATH}?sessionId=${sessionId}`, { signWith, ...(origin ? { headers: { origin } } : {}) })
  const command = async (answers = [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['macOS'] }]): Promise<QuestionResponseCommand> => {
    const response = await get(); expect(response.status).toBe(200)
    expect(response.proofValid).toBe(true)
    const result: any = response.json()
    const { kind: _kind, answerable: _answerable, questions: _questions, ...identity } = result.questions[0]
    return { ...identity, protocolVersion: '2', commandId: 'answer-1', answers }
  }
  const post = (command: unknown, signWith = TOKEN, origin?: string) => signedFetch(base, TOKEN, QUESTION_RESPONSE_PATH,
    { body: command, signWith, ...(origin ? { headers: { origin } } : {}) })
  cleanup.push(async () => { executor.disconnect(); socket.terminate(); await server.close() })
  return { ...fixture, transport, socket, base, get, post, command,
    hold() { hold = true }, tamper(fn: (result: any) => any) { tamper = fn }, get requests() { return requests } }
}

describe('authenticated question HTTP + renderer integration (mock Desktop only)', () => {
  it('lists the open card with original labels and answers it exactly once', async () => {
    const app = await mockDesktop()
    const listed: any = await (await app.get()).json()
    expect(listed).toMatchObject({ status: 'ok', sessionId: SESSION, questions: [{ kind: 'question', answerable: true,
      questions: [{ id: 'q1', options: [{ label: 'A (Recommended)' }, { label: 'B' }] }, { id: 'q2', multiSelect: true }] }] })
    const command = await app.command()
    const response = await app.post(command)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ protocolVersion: '2', sessionId: SESSION, commandId: 'answer-1', status: 'ok' })
    expect((await app.post({ ...command, commandId: 'duplicate' })).status).toBe(409)
    expect(app.answer).toHaveBeenCalledExactlyOnceWith({ answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['macOS'] }] })
  })

  it('returns an empty list when nothing is asked', async () => {
    const app = await mockDesktop(); app.statuses.clear()
    const response = await app.get()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok', questions: [] })
  })

  it('maps renderer refusals to 409 and never answers', async () => {
    const app = await mockDesktop()
    const incomplete = await app.post(await app.command([{ id: 'q1', selected: ['B'] }]))
    expect(incomplete.status).toBe(409)
    expect(await incomplete.json()).toMatchObject({ error: { code: 'QUESTION_ANSWERS_INCOMPLETE' } })
    const command = await app.command()
    for (const invalid of [{ requestId: 'question:replaced' }, { sessionId: OTHER }, { context: '{}' }, { generation: 2 }]) {
      expect((await app.post({ ...command, ...invalid })).status).not.toBe(200)
    }
    app.row.displayTitle = 'changed while displayed'
    const changed = await app.post(command)
    expect(changed.status).toBe(409)
    expect(await changed.json()).toMatchObject({ error: { code: 'QUESTION_REPLACED_OR_CHANGED' } })
    expect(app.answer).not.toHaveBeenCalled()
  })

  it('refuses a free-text question with QUESTION_NOT_ANSWERABLE_HERE', async () => {
    const app = await mockDesktop([{ id: 'free', question: 'Describe the bug' }])
    const listed: any = await (await app.get()).json()
    expect(listed.questions[0]).toMatchObject({ answerable: false, questions: [{ id: 'free', options: [] }] })
    const response = await app.post(await app.command([{ id: 'free', selected: ['anything'] }]))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'QUESTION_NOT_ANSWERABLE_HERE' } })
    expect(app.answer).not.toHaveBeenCalled()
  })

  it('requires a challenge proof, refuses browser origins and validates request bounds', async () => {
    const app = await mockDesktop(); const command = await app.command()
    const stranger = randomToken()
    expect((await app.get(SESSION, stranger)).status).toBe(401)
    expect((await app.get(SESSION, TOKEN, 'https://untrusted.example')).status).toBe(403)
    expect((await app.post(command, stranger)).status).toBe(401)
    expect((await app.post(command, TOKEN, 'dsh-app://app')).status).toBe(403)
    expect((await app.post({ ...command, answers: [{ id: 'q1', selected: ['B'], custom: 'text' }] })).status).toBe(400)
    expect((await app.post({ ...command, context: 'x'.repeat(17_000) })).status).toBe(413)
    expect((await signedFetch(app.base, TOKEN, QUESTIONS_PATH)).status).toBe(400)
    expect((await signedFetch(app.base, TOKEN, `${QUESTIONS_PATH}?sessionId=${SESSION}&x=1`)).status).toBe(400)
    expect((await signedFetch(app.base, TOKEN, `${QUESTIONS_PATH}?sessionId=${SESSION}`, { method: 'POST' })).status).toBe(405)
    expect((await signedFetch(app.base, TOKEN, QUESTION_RESPONSE_PATH, { method: 'GET' })).status).toBe(405)
    // The old static bearer header is refused on both question endpoints.
    expect((await fetch(`${app.base}${QUESTIONS_PATH}?sessionId=${SESSION}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(401)
    expect((await fetch(`${app.base}${QUESTION_RESPONSE_PATH}`, { method: 'POST', body: JSON.stringify(command),
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } })).status).toBe(401)
    expect(app.answer).not.toHaveBeenCalled()
  })

  it('fits the largest accepted observation inside the default request body', async () => {
    // Close to the 12 000-byte observation cap; the response echoes only context and labels.
    const app = await mockDesktop([{ id: 'q', question: 'q'.repeat(2_500), options: Array.from({ length: 16 },
      (_, i) => ({ label: `${'选'.repeat(20)}${i}` })), multiSelect: true }])
    const labels = Array.from({ length: 16 }, (_, i) => `${'选'.repeat(20)}${i}`)
    const command = await app.command([{ id: 'q', selected: labels }])
    expect(Buffer.byteLength(JSON.stringify(command))).toBeLessThan(16_384)
    expect((await app.post(command)).status).toBe(200)
    expect(app.answer).toHaveBeenCalledOnce()
  })

  it('does not accept a renderer result for another task or a malformed observation', async () => {
    const app = await mockDesktop()
    app.tamper(result => ({ ...result, sessionId: OTHER }))
    const other = await app.get()
    expect(other.status).toBe(503)
    expect(await other.json()).toMatchObject({ error: { code: 'INVALID_QUESTION_RESULT' } })
    app.tamper(result => ({ ...result, questions: [{ ...result.questions[0], extra: true }] }))
    expect(await (await app.get()).json()).toMatchObject({ error: { code: 'INVALID_QUESTION_RESULT' } })
  })

  it('invalidates outstanding RPCs on renderer disconnect and bounds the wait', async () => {
    const app = await mockDesktop(); const command = await app.command()
    app.hold()
    const timedOut = await app.get()
    expect(timedOut.status).toBe(503)
    expect(await timedOut.json()).toMatchObject({ error: { code: 'QUESTION_ACK_TIMEOUT' } })
    const waiting = app.get()
    await expect.poll(() => app.requests).toBe(3)
    app.socket.close()
    expect((await waiting).status).toBe(503)
    await expect.poll(() => app.transport.rendererConnected).toBe(false)
    expect((await app.post(command)).status).toBe(503)
    expect(app.answer).not.toHaveBeenCalled()
  })
})
