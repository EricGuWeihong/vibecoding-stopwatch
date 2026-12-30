import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseApprovalResponse, parseCompanionCommand, type ApprovalResponseCommand } from '../src/protocol.js'
import { approvalFixture, SESSION, OTHER } from './fixtures/approval-fixture.js'

afterEach(() => vi.useRealTimers())

describe('request-scoped public pending approvals (mock only)', () => {
  it('returns bounded complete context, stable observation, and no navigation or network calls', () => {
    const f = approvalFixture()
    const first = f.command()
    expect(f.command()).toEqual(first)
    expect(JSON.parse(first.context)).toMatchObject({ providerId: 'dsh', sessionId: SESSION,
      requestId: 'approval:1', toolName: 'shell', callId: 'call-1', cwd: 'C:/work',
      arguments: '{"command":"echo 审批","cwd":"C:/work"}', turn: 3, step: 2 })
    expect(f.pending.answer).not.toHaveBeenCalled()
  })

  it('leaves an approval with an unknown field or an unknown Session origin in Desktop', () => {
    const extended = approvalFixture()
    ;(extended.pending as Record<string, unknown>).scope = 'always'
    expect(extended.executor.observe(SESSION)).toMatchObject({ status: 'unavailable', error: { code: 'APPROVAL_CONTEXT_UNAVAILABLE' } })
    const nested = approvalFixture()
    ;(nested.row as Record<string, unknown>).origin = 'automation'
    expect(nested.executor.observe(SESSION)).toMatchObject({ status: 'unavailable' })
    expect(extended.pending.answer).not.toHaveBeenCalled()
    expect(nested.pending.answer).not.toHaveBeenCalled()
  })

  for (const [decision, outcome] of [['allow', 'allowed-once'], ['deny', 'rejected']] as const) {
    it(`calls only the exact one-shot ${outcome} action`, async () => {
      const f = approvalFixture(); const command = { ...f.command(), decision }
      expect(await f.executor.respond(command)).toMatchObject({ status: 'ok', sessionId: SESSION, commandId: 'choice-1' })
      expect(f.pending.answer).toHaveBeenCalledExactlyOnceWith(outcome)
      expect((await f.executor.respond({ ...command, commandId: 'duplicate-new-id' })).status).not.toBe('ok')
      expect(f.pending.answer).toHaveBeenCalledTimes(1)
    })
  }

  for (const [field, value] of Object.entries({ sessionId: OTHER, requestId: 'approval:2', observationId: 'wrong',
    rendererId: 'renderer-2', generation: 2, context: '{}', expiresAt: '2099-01-01T00:00:00Z', decision: 'always', protocolVersion: '3' })) {
    it(`rejects changed ${field} before calling the SDK`, async () => {
      const f = approvalFixture(); const command = f.command()
      expect((await f.executor.respond({ ...command, [field]: value } as never)).status).not.toBe('ok')
      expect(f.pending.answer).not.toHaveBeenCalled()
    })
  }

  for (const change of ['same-key-replacement', 'binding-generation', 'arguments', 'reason', 'cwd', 'title',
    'withdrawn', 'missing', 'closed-turn', 'tool-result', 'callback', 'archived', 'subagent', 'disconnected'] as const) {
    it(`fails closed after ${change}`, async () => {
      const f = approvalFixture(); const command = f.command()
      if (change === 'same-key-replacement') f.statuses.set(SESSION, { pendingInteraction: { ...f.pending } })
      if (change === 'binding-generation') f.replaceBinding()
      if (change === 'arguments') f.entries[1].event.data.arguments = '{"command":"different"}'
      if (change === 'reason') f.pending.reason = 'different permission'
      if (change === 'cwd') f.row.cwd = 'C:/other'
      if (change === 'title') f.row.displayTitle = 'different task'
      if (change === 'withdrawn') f.withdraw()
      if (change === 'missing') f.statuses.clear()
      if (change === 'closed-turn') f.entries.push({ type: 'event', event: { type: 'turn/end', data: {} } })
      if (change === 'tool-result') f.entries.push({ type: 'event', event: { type: 'tool/result', data: { message: { toolCallId: 'call-1' } } } })
      const originalAnswer = f.pending.answer
      if (change === 'callback') f.pending.answer = vi.fn(async () => {})
      if (change === 'archived') f.workspaces.archivedSessionIds.push(SESSION)
      if (change === 'subagent') (f.row as any).origin = 'subagent'
      if (change === 'disconnected') f.executor.disconnect()
      expect((await f.executor.respond(command)).status).not.toBe('ok')
      expect(originalAnswer).not.toHaveBeenCalled()
      expect(f.pending.answer).not.toHaveBeenCalled()
    })
  }

  it('rejects expired observation and already-aborted request', async () => {
    vi.useFakeTimers()
    const f = approvalFixture(); const command = f.command()
    const aborted = new AbortController(); aborted.abort()
    expect((await f.executor.respond(command, aborted.signal)).status).not.toBe('ok')
    vi.advanceTimersByTime(30_001)
    expect((await f.executor.respond(command)).status).not.toBe('ok')
    expect(f.pending.answer).not.toHaveBeenCalled()
  })

  it('does not retry an uncertain SDK settlement or lost acknowledgement', async () => {
    const f = approvalFixture(); const command = f.command()
    f.pending.answer.mockImplementationOnce(async () => { throw Error('unknown outcome') })
    expect((await f.executor.respond(command)).status).toBe('unavailable')
    expect((await f.executor.respond(command)).status).not.toBe('ok')
    expect(f.executor.observe(SESSION).status).not.toBe('ok')
    expect(f.pending.answer).toHaveBeenCalledTimes(1)
  })

  it('rejects ambiguous, missing and oversized tool context without truncating', () => {
    for (const mode of ['missing', 'oversized', 'duplicate']) {
      const f = approvalFixture()
      if (mode === 'missing') f.entries.pop()
      if (mode === 'oversized') f.entries[1].event.data.arguments = 'x'.repeat(12_001)
      if (mode === 'duplicate') f.entries.push(f.entries[1])
      expect(f.executor.observe(SESSION).status).toBe('unavailable')
      expect(f.pending.answer).not.toHaveBeenCalled()
    }
  })

  it('retires an observed changed context even if the previous context later returns', async () => {
    const f = approvalFixture(); const command = f.command()
    const before = f.pending.reason
    f.pending.reason = 'replacement context'
    expect(f.executor.observe(SESSION).status).toBe('ok')
    f.pending.reason = before
    expect((await f.executor.respond(command)).status).not.toBe('ok')
    expect(f.pending.answer).not.toHaveBeenCalled()
  })

  it('bounds UTF-8 payload bytes and rejects non-JSON localized context', () => {
    const f = approvalFixture()
    f.entries[1].event.data.arguments = '审批'.repeat(3_000)
    expect(f.executor.observe(SESSION).status).toBe('unavailable')
    f.entries[1].event.data.arguments = '{}'
    f.pending.displayReason = { namespace: 'shell', key: (() => 'hidden') as never }
    expect(f.executor.observe(SESSION).status).toBe('unavailable')
    expect(f.pending.answer).not.toHaveBeenCalled()
  })

  it('returns an empty list when a valid task has no pending interaction', () => {
    const f = approvalFixture(); f.statuses.clear()
    expect(f.executor.observe(SESSION)).toMatchObject({ status: 'ok', approvals: [] })
    expect(f.executor.observe(OTHER).status).toBe('unavailable')
  })

  it('bounds tickets without evicting live request identities', () => {
    const f = approvalFixture()
    for (let i = 0; i < 32; i++) { f.pending.reason = String(i); expect(f.executor.observe(SESSION).status).toBe('ok') }
    f.pending.reason = 'overflow'
    expect(f.executor.observe(SESSION)).toMatchObject({ error: { code: 'APPROVAL_CAPACITY' } })
  })

  it('keeps protocol-2 composer operations separate and validates explicit bounded response', () => {
    const f = approvalFixture(); const command = f.command()
    expect(parseApprovalResponse(command)).toEqual(command)
    expect(parseApprovalResponse({ ...command, decision: 'allowed-always' })).toBeNull()
    expect(parseApprovalResponse({ ...command, context: 'x'.repeat(12_001) })).toBeNull()
    expect(parseApprovalResponse({ ...command, unexpected: true })).toBeNull()
    expect(parseCompanionCommand({ protocolVersion: '2', commandId: 'legacy', sessionId: SESSION,
      expiresAt: command.expiresAt, operation: 'focus' }).ok).toBe(true)
    expect(parseCompanionCommand({ ...command, operation: 'allow' }).ok).toBe(false)
  })
})
