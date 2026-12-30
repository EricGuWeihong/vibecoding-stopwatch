import { afterEach, describe, expect, it, vi } from 'vitest'
import { questionCapability, questionShapeKnown, sessionWaiting } from '../src/client.js'
import { parseQuestionObservation, parseQuestionResponse, type QuestionResponseCommand } from '../src/protocol.js'
import { defaultQuestions, questionFixture, SESSION, OTHER } from './fixtures/question-fixture.js'

afterEach(() => vi.useRealTimers())

describe('pending ask_user_question cards (mock only)', () => {
  it('observes an answerable card with original labels and exact context, without answering', () => {
    const f = questionFixture()
    const observation = f.observe()
    expect(observation).toMatchObject({ requestId: `question:${SESSION}:call_1`, sessionId: SESSION,
      rendererId: 'renderer-1', generation: 1, kind: 'question', answerable: true })
    expect(observation.questions).toEqual([
      { id: 'q1', header: '方案', question: '用哪种实现？', multiSelect: false, options: [
        { label: 'A (Recommended)', description: '最小改动' }, { label: 'B' }] },
      { id: 'q2', question: '要覆盖哪些平台？', multiSelect: true, options: [
        { label: 'Windows' }, { label: 'macOS' }, { label: 'Linux' }] },
    ])
    expect(JSON.parse(observation.context)).toMatchObject({ applicationId: 'deepseek-harness-desktop', providerId: 'dsh',
      sessionId: SESSION, title: 'Exact task', requestId: `question:${SESSION}:call_1`, callId: 'call_1', kind: 'question' })
    expect(Date.parse(observation.expiresAt) - Date.now()).toBeLessThanOrEqual(30_000)
    // A second read returns the same live ticket.
    expect(f.observe()).toEqual(observation)
    expect(parseQuestionObservation(observation)).toEqual(observation)
    expect(f.answer).not.toHaveBeenCalled()
  })

  it('reports a plan-review card under its own kind', () => {
    const f = questionFixture([{ id: 'plan', question: 'Approve this plan?', detail: '# Plan\n- step',
      intent: { kind: 'plan-review', approve: 'Approve' }, options: [{ label: 'Approve' }, { label: 'Revise' }] }], 'plan-review')
    expect(f.observe()).toMatchObject({ kind: 'plan-review', answerable: true,
      questions: [{ id: 'plan', detail: '# Plan\n- step', multiSelect: false }] })
  })

  it('returns an empty list for a read-only review card, a closed card, a card without channel, or no question', () => {
    const review = questionFixture(); review.pending.review = [{ id: 'q1', selected: ['B'] }]
    expect(review.executor.observe(SESSION)).toMatchObject({ status: 'ok', questions: [] })
    const closed = questionFixture(); closed.pending.setSnapshot({ closed: true })
    expect(closed.executor.observe(SESSION)).toMatchObject({ status: 'ok', questions: [] })
    const none = questionFixture(); none.pending.setSnapshot({ channel: 'none' })
    expect(none.executor.observe(SESSION)).toMatchObject({ status: 'ok', questions: [] })
    const approval = questionFixture(); approval.statuses.set(SESSION, { pendingInteraction: { kind: 'approval' } })
    expect(approval.executor.observe(SESSION)).toMatchObject({ status: 'ok', questions: [] })
    const nothing = questionFixture(); nothing.statuses.clear()
    expect(nothing.executor.observe(SESSION)).toMatchObject({ status: 'ok', questions: [] })
    expect(nothing.executor.observe(OTHER).status).toBe('unavailable')
  })

  it('accepts the continued (rpc) channel and refuses an unknown channel', () => {
    const rpc = questionFixture(); rpc.pending.setSnapshot({ state: 'continued', channel: 'rpc' })
    expect(rpc.observe().answerable).toBe(true)
    const unknown = questionFixture(); unknown.pending.setSnapshot({ channel: 'carrier-pigeon' })
    expect(unknown.executor.observe(SESSION)).toMatchObject({ status: 'unavailable', error: { code: 'QUESTION_CONTEXT_UNAVAILABLE' } })
  })

  it('shows but refuses free-text, approval-intent and unknown-intent questions', async () => {
    for (const item of [
      { id: 'free', question: 'Describe it' },
      { id: 'empty', question: 'Pick', options: [] },
      { id: 'perm', question: 'Allow?', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', always: 'Always' },
        options: [{ label: 'Allow' }, { label: 'Deny' }, { label: 'Always' }] },
      { id: 'future', question: 'Pick', intent: { kind: 'future' }, options: [{ label: 'X' }] },
      { id: 'many', question: 'Pick', options: Array.from({ length: 17 }, (_, i) => ({ label: `o${i}` })) },
      { id: 'dup', question: 'Pick', options: [{ label: 'X' }, { label: 'X' }] },
    ]) {
      const f = questionFixture([item])
      const observation = f.observe()
      expect(observation.answerable, item.id).toBe(false)
      expect(sessionWaiting(f.statuses.get(SESSION), true), item.id).toBe(item.id === 'perm' ? 'approval' : 'question')
      const command = f.command([{ id: item.id, selected: [(item.options ?? [{ label: 'X' }])[0]?.label ?? 'X'] }])
      expect(await f.executor.respond(command)).toMatchObject({ status: 'rejected', error: { code: 'QUESTION_NOT_ANSWERABLE_HERE' } })
      expect(f.answer).not.toHaveBeenCalled()
    }
  })

  it('shows but refuses a card whose request identity exceeds the 160-character Watch limit', async () => {
    const prefix = `question:${SESSION}:`.length
    const atLimit = questionFixture(undefined, 'question', 'c'.repeat(160 - prefix))
    expect(atLimit.observe()).toMatchObject({ answerable: true })
    expect(atLimit.observe().requestId).toHaveLength(160)
    const over = questionFixture(undefined, 'question', 'c'.repeat(161 - prefix))
    let observation!: ReturnType<typeof over.observe>
    expect(() => { observation = over.observe() }).not.toThrow()
    expect(observation.requestId).toHaveLength(161)
    expect(observation.answerable).toBe(false)
    expect(parseQuestionObservation(observation)).toEqual(observation)
    const command = over.command()
    expect(parseQuestionResponse(command)).toEqual(command)
    expect(await over.executor.respond(command)).toMatchObject({ status: 'rejected', error: { code: 'QUESTION_NOT_ANSWERABLE_HERE' } })
    expect(over.answer).not.toHaveBeenCalled()
    // Beyond the protocol's 256-character identity bound the card stays in Desktop without throwing.
    const huge = questionFixture(undefined, 'question', 'c'.repeat(257 - prefix))
    expect(huge.executor.observe(SESSION)).toMatchObject({ status: 'unavailable', error: { code: 'QUESTION_CONTEXT_UNAVAILABLE' } })
  })

  it('leaves unknown card or question shapes in Desktop', () => {
    const extended = questionFixture(); (extended.pending as any).allowCustom = true
    expect(extended.executor.observe(SESSION)).toMatchObject({ status: 'unavailable', error: { code: 'QUESTION_CONTEXT_UNAVAILABLE' } })
    const item = questionFixture([{ ...defaultQuestions()[0], secret: 1 }])
    expect(item.executor.observe(SESSION).status).toBe('unavailable')
    const tooMany = questionFixture(Array.from({ length: 9 }, (_, i) => ({ id: `q${i}`, question: 'x', options: [{ label: 'a' }] })))
    expect(tooMany.executor.observe(SESSION).status).toBe('unavailable')
    const duplicateIds = questionFixture([defaultQuestions()[0], defaultQuestions()[0]])
    expect(duplicateIds.executor.observe(SESSION).status).toBe('unavailable')
    const subagent = questionFixture(); (subagent.row as any).origin = 'subagent'
    expect(subagent.executor.observe(SESSION).status).toBe('unavailable')
    const archived = questionFixture(); archived.workspaces.archivedSessionIds.push(SESSION)
    expect(archived.executor.observe(SESSION).status).toBe('unavailable')
  })

  it('refuses oversized content instead of truncating it', () => {
    const f = questionFixture([{ id: 'q', question: '问题'.repeat(4_000), options: [{ label: 'A' }] }])
    expect(f.executor.observe(SESSION)).toMatchObject({ status: 'unavailable', error: { code: 'QUESTION_CONTEXT_TOO_LARGE' } })
    const plan = questionFixture([{ id: 'q', question: 'Plan?', detail: 'x'.repeat(12_001), options: [{ label: 'A' }] }])
    expect(plan.executor.observe(SESSION)).toMatchObject({ error: { code: 'QUESTION_CONTEXT_TOO_LARGE' } })
  })

  it('answers the whole batch once, in question order, with the original labels', async () => {
    const f = questionFixture()
    const command = f.command([{ id: 'q2', selected: ['Linux', 'Windows'] }, { id: 'q1', selected: ['A (Recommended)'] }])
    expect(await f.executor.respond(command)).toEqual({ protocolVersion: '2', sessionId: SESSION, commandId: 'answer-1', status: 'ok' })
    expect(f.answer).toHaveBeenCalledExactlyOnceWith({ answers: [
      { id: 'q1', selected: ['A (Recommended)'] }, { id: 'q2', selected: ['Linux', 'Windows'] }] })
    expect((await f.executor.respond({ ...command, commandId: 'answer-2' })).status).not.toBe('ok')
    expect(f.executor.observe(SESSION)).toMatchObject({ error: { code: 'QUESTION_ALREADY_RESPONDED' } })
    expect(f.answer).toHaveBeenCalledTimes(1)
  })

  for (const [name, answers, code] of [
    ['missing question', [{ id: 'q1', selected: ['B'] }], 'QUESTION_ANSWERS_INCOMPLETE'],
    ['unknown question', [{ id: 'q1', selected: ['B'] }, { id: 'q9', selected: ['Windows'] }], 'QUESTION_ANSWERS_INCOMPLETE'],
    ['duplicate question', [{ id: 'q1', selected: ['B'] }, { id: 'q1', selected: ['B'] }], 'QUESTION_ANSWERS_INCOMPLETE'],
    ['label without suffix', [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['Windows'] }], 'QUESTION_ANSWER_INVALID'],
    ['label from another question', [{ id: 'q1', selected: ['Windows'] }, { id: 'q2', selected: ['Windows'] }], 'QUESTION_ANSWER_INVALID'],
    ['duplicate label', [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Linux', 'Linux'] }], 'QUESTION_ANSWER_INVALID'],
    ['two labels on single-select', [{ id: 'q1', selected: ['A (Recommended)', 'B'] }, { id: 'q2', selected: ['Linux'] }], 'QUESTION_SINGLE_SELECT'],
    ['skipped question', [{ id: 'q1', selected: [] }, { id: 'q2', selected: ['Linux'] }], 'QUESTION_ANSWER_EMPTY'],
  ] as const) {
    it(`refuses ${name} without consuming the ticket`, async () => {
      const f = questionFixture(); const command = f.command(answers as never)
      expect(await f.executor.respond(command)).toMatchObject({ status: 'rejected', error: { code } })
      expect(f.answer).not.toHaveBeenCalled()
      expect((await f.executor.respond(f.command())).status).toBe('ok')
    })
  }

  for (const [field, value] of Object.entries({ sessionId: OTHER, requestId: 'question:other', observationId: 'wrong',
    rendererId: 'renderer-2', generation: 2, context: '{}', expiresAt: '2099-01-01T00:00:00Z', protocolVersion: '3' })) {
    it(`rejects changed ${field} before answering`, async () => {
      const f = questionFixture(); const command = f.command()
      expect((await f.executor.respond({ ...command, [field]: value } as never)).status).not.toBe('ok')
      expect(f.answer).not.toHaveBeenCalled()
    })
  }

  for (const change of ['replacement', 'binding-generation', 'question-text', 'title', 'closed', 'channel-none',
    'callback', 'withdrawn', 'archived', 'disconnected'] as const) {
    it(`fails closed after ${change}`, async () => {
      const f = questionFixture(); const command = f.command()
      const originalAnswer = f.answer
      if (change === 'replacement') {
        const other = questionFixture()
        f.statuses.set(SESSION, { pendingInteraction: other.pending })
      }
      if (change === 'binding-generation') f.replaceBinding()
      if (change === 'question-text') f.pending.questions = [{ ...defaultQuestions()[0], question: 'changed' }, defaultQuestions()[1]]
      if (change === 'title') f.row.displayTitle = 'different task'
      if (change === 'closed') f.pending.setSnapshot({ closed: true })
      if (change === 'channel-none') f.pending.setSnapshot({ channel: 'none' })
      if (change === 'callback') Object.defineProperty(f.pending, 'answer', { value: vi.fn(async () => {}), enumerable: false })
      if (change === 'withdrawn') f.statuses.clear()
      if (change === 'archived') f.workspaces.archivedSessionIds.push(SESSION)
      if (change === 'disconnected') f.executor.disconnect()
      const result = await f.executor.respond(command)
      expect(result.status).not.toBe('ok')
      if (!['disconnected'].includes(change)) expect(result.error?.code).toBe('QUESTION_REPLACED_OR_CHANGED')
      expect(originalAnswer).not.toHaveBeenCalled()
      // Consumed: a restored card does not revive the old ticket.
      expect((await f.executor.respond(command)).status).not.toBe('ok')
    })
  }

  it('rejects an expired observation and an already-aborted request', async () => {
    vi.useFakeTimers()
    const f = questionFixture(); const command = f.command()
    const aborted = new AbortController(); aborted.abort()
    expect((await f.executor.respond(command, aborted.signal)).status).toBe('unavailable')
    vi.advanceTimersByTime(30_001)
    expect(await f.executor.respond(command)).toMatchObject({ error: { code: 'QUESTION_IDENTITY_MISMATCH' } })
    expect(f.answer).not.toHaveBeenCalled()
  })

  it('does not retry an uncertain settlement', async () => {
    const f = questionFixture(); const command = f.command()
    f.answer.mockImplementationOnce(async () => { throw Error('no channel accepts an answer yet') })
    expect(await f.executor.respond(command)).toMatchObject({ status: 'unavailable', error: { code: 'QUESTION_RESPONSE_UNCONFIRMED' } })
    expect((await f.executor.respond(command)).status).not.toBe('ok')
    expect(f.answer).toHaveBeenCalledTimes(1)
  })

  it('reports the capability from observed card shapes', () => {
    const f = questionFixture()
    expect(questionShapeKnown(f.pending)).toBe(true)
    expect(questionCapability(new Map())).toBe('unobserved')
    expect(questionCapability(new Map([['s', { pendingInteraction: { kind: 'approval' } }]]))).toBe('unobserved')
    expect(questionCapability(new Map([['s', { pendingInteraction: f.pending }]]))).toBe('ok')
    expect(questionCapability(new Map([['s', { pendingInteraction: { kind: 'question', key: 'k' } }]]))).toBe('missing')
  })
})

describe('question response parsing', () => {
  const valid = (): QuestionResponseCommand => questionFixture().command()

  it('accepts a complete bounded response and returns a fresh copy', () => {
    const command = valid()
    const parsed = parseQuestionResponse(command)
    expect(parsed).toEqual(command)
    expect(parsed).not.toBe(command)
  })

  it('refuses unsupported fields, free text and out-of-bound answers', () => {
    const command = valid()
    expect(parseQuestionResponse({ ...command, unexpected: true })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: [{ id: 'q1', selected: ['B'], custom: 'free text' }] })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: [] })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: Array.from({ length: 9 }, (_, i) => ({ id: `q${i}`, selected: ['a'] })) })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: [{ id: 'q1', selected: Array.from({ length: 17 }, (_, i) => `l${i}`) }] })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: [{ id: 'q1', selected: ['x'.repeat(513)] }] })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: [{ id: 'q1', selected: [''] }] })).toBeNull()
    expect(parseQuestionResponse({ ...command, answers: [{ id: '', selected: ['a'] }] })).toBeNull()
    expect(parseQuestionResponse({ ...command, context: 'x'.repeat(12_001) })).toBeNull()
    expect(parseQuestionResponse({ ...command, expiresAt: new Date(Date.now() + 60_000).toISOString() })).toBeNull()
    expect(parseQuestionResponse({ ...command, requestId: 'has space' })).toBeNull()
    expect(parseQuestionResponse({ ...command, decision: 'allow' })).toBeNull()
  })
})
