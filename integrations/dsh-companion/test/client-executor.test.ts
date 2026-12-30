import { describe, expect, it, vi } from 'vitest'
import {
  DshClientExactSessionExecutor,
  type UiSessionBinding,
} from '../src/client-executor.js'
import { PROTOCOL_VERSION, type CompanionCommand } from '../src/protocol.js'
import { approvalCapability, catalogLookup, composerCapability } from '../src/client.js'

function command(operation: CompanionCommand['operation'], text?: string): CompanionCommand {
  return {
    protocolVersion: PROTOCOL_VERSION,
    commandId: `command-${operation}`,
    expiresAt: new Date(Date.now() + 10_000).toISOString(),
    sessionId: 'session-target',
    operation,
    ...(text === undefined ? {} : { text }),
  }
}

function binding(
  sessionId: string,
  setDraft = vi.fn(),
  submit = vi.fn(),
  input: { draft: string; phase: string } = { draft: '', phase: 'plain' },
): UiSessionBinding {
  return {
    key: sessionId,
    ctx: { conversation: { input: { for: () => ({ focus: vi.fn() }) } } } as unknown as UiSessionBinding['ctx'],
    hooks: { input: { getSnapshot: () => input } },
    props: {
      sessionId,
      inputActions: { setDraft, submit },
    },
  }
}

describe('DshClientExactSessionExecutor', () => {
  it('does not confirm a mutation against a replaced same-id binding generation', async () => {
    const input = { draft: '', phase: 'plain' }
    let active = binding('session-target', vi.fn(), vi.fn(), input)
    active.props.inputActions.setDraft = () => { input.draft = 'new'; active = binding('session-target', vi.fn(), vi.fn(), input) }
    const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => active } } } })
    expect(await executor.executeExact(command('draft', 'new'))).toMatchObject({ status: 'rejected', code: 'POST_SESSION_MISMATCH' })
  })

  it('focuses the composer in the verified official session scope, never a root scope', async () => {
    const exact = binding('session-target')
    const focus = vi.fn()
    const resolveInput = vi.fn((scope: unknown) => {
      expect(scope).toBe(exact.ctx)
      return { focus }
    })
    exact.ctx.conversation.input.for = resolveInput as never
    const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => exact } } } })
    expect((await executor.executeExact(command('focus'))).status).toBe('applied')
    expect(resolveInput).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
  })

  it('keeps exact session-scoped focus and draft available when the optional DOM focus handle throws', async () => {
    const input = { draft: '', phase: 'plain' }
    const setDraft = vi.fn((value: string) => { input.draft = value })
    const exact = binding('session-target', setDraft, vi.fn(), input)
    exact.ctx.conversation.input.for = (() => ({ focus: () => { throw new Error('DOM focus unavailable') } })) as never
    const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => exact } } } })

    expect(await executor.executeExact(command('focus'))).toEqual({
      status: 'applied', actualActiveSessionId: 'session-target',
    })
    expect(await executor.executeExact(command('draft', 'hello'))).toEqual({
      status: 'applied', actualActiveSessionId: 'session-target',
    })
    expect(setDraft).toHaveBeenCalledWith('hello')
  })

  it('never writes after a focus callback replaces the same-id session generation', async () => {
    const setDraft = vi.fn()
    let active = binding('session-target', setDraft)
    active.ctx.conversation.input.for = (() => ({ focus: () => { active = binding('session-target') } })) as never
    const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => active } } } })
    expect(await executor.executeExact(command('draft', 'must not land'))).toMatchObject({ status: 'rejected', code: 'SESSION_MISMATCH' })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('accepts an exact focus without requiring an unpublished composer scope', async () => {
    // Some Desktop releases do not publish conversation.input on the binding context.
    const exact = { ...binding('session-target'), ctx: {} as UiSessionBinding['ctx'] }
    const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => exact } } } })
    expect(await executor.executeExact(command('focus'))).toEqual({
      status: 'applied', actualActiveSessionId: 'session-target',
    })
  })

  it('writes through the latest exact same-id binding generation', async () => {
    const staleSetDraft = vi.fn()
    const currentInput = { draft: '', phase: 'plain' }
    const currentSetDraft = vi.fn((value: string) => { currentInput.draft = value })
    const stale = binding('session-target', staleSetDraft)
    const current = binding('session-target', currentSetDraft, vi.fn(), currentInput)
    const snapshots = [stale, current, current]
    const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => snapshots.shift() ?? current } } } })
    expect((await executor.executeExact(command('draft', 'current draft'))).status).toBe('applied')
    expect(staleSetDraft).not.toHaveBeenCalled()
    expect(currentSetDraft).toHaveBeenCalledWith('current draft')
  })

  it('opens and confirms the exact session for focus', async () => {
    let active = binding('session-other')
    const openSession = vi.fn((sessionId: string) => { active = binding(sessionId) })
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession },
      uiSession: { adapter: { current: { getSnapshot: () => active } } },
    })

    const result = await executor.executeExact(command('focus'))

    expect(openSession).toHaveBeenCalledWith('session-target')
    expect(result).toEqual({ status: 'applied', actualActiveSessionId: 'session-target' })
  })

  it('skips redundant navigation when the exact session is already visible', async () => {
    const openSession = vi.fn()
    const exact = binding('session-target')
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession },
      uiSession: { adapter: { current: { getSnapshot: () => exact } } },
    })

    expect((await executor.executeExact(command('focus'))).status).toBe('applied')
    expect(openSession).not.toHaveBeenCalled()
  })

  it('re-resolves immediately before draft mutation', async () => {
    const setDraft = vi.fn()
    const exact = binding('session-target', setDraft)
    const changed = binding('session-other', setDraft)
    const snapshots = [exact, changed]
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => snapshots.shift() ?? changed } } },
    })

    const result = await executor.executeExact(command('draft', 'hello'))

    expect(result).toMatchObject({ status: 'rejected', code: 'SESSION_MISMATCH' })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('uses the verified composer actions for draft, clear, and submit', async () => {
    const setDraft = vi.fn()
    const submit = vi.fn()
    const input = { draft: '', phase: 'plain' }
    setDraft.mockImplementation((value: string) => { input.draft = value })
    submit.mockImplementation(() => { input.draft = ''; input.phase = 'submitting' })
    const exact = binding('session-target', setDraft, submit, input)
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => exact } } },
    })

    expect((await executor.executeExact(command('draft', 'hello'))).status).toBe('applied')
    expect((await executor.executeExact(command('clear'))).status).toBe('applied')
    input.draft = 'send me'
    input.phase = 'plain'
    expect((await executor.executeExact(command('submit'))).status).toBe('applied')
    expect(setDraft).toHaveBeenNthCalledWith(1, 'hello')
    expect(setDraft).toHaveBeenNthCalledWith(2, '')
    expect(submit).toHaveBeenCalledOnce()
  })

  it('does not report success when the post-operation identity changes', async () => {
    const setDraft = vi.fn()
    const input = { draft: '', phase: 'plain' }
    setDraft.mockImplementation((value: string) => { input.draft = value })
    const exact = binding('session-target', setDraft, vi.fn(), input)
    const changed = binding('session-other', setDraft)
    // Reads: initial binding, capability check, before, focused, after (changed).
    const snapshots = [exact, exact, exact, exact, changed]
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => snapshots.shift() ?? changed } } },
    })

    const result = await executor.executeExact(command('draft', 'hello'))

    expect(setDraft).toHaveBeenCalledWith('hello')
    expect(result).toMatchObject({
      status: 'rejected',
      actualActiveSessionId: 'session-other',
      code: 'POST_SESSION_MISMATCH',
    })
  })

  it('fails closed when the composer is busy or a draft mutation is not confirmed', async () => {
    const setDraft = vi.fn()
    const busy = binding('session-target', setDraft, vi.fn(), { draft: '', phase: 'submitting' })
    const busyExecutor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => busy } } },
    })
    expect(await busyExecutor.executeExact(command('draft', 'hello'))).toMatchObject({
      status: 'rejected', code: 'COMPOSER_BUSY',
    })
    expect(setDraft).not.toHaveBeenCalled()

    const unchanged = binding('session-target', setDraft)
    const unchangedExecutor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => unchanged } } },
    })
    expect(await unchangedExecutor.executeExact(command('draft', 'hello'))).toMatchObject({
      status: 'rejected', code: 'DRAFT_NOT_CONFIRMED',
    })
  })

  it('times out without mutating when exact identity never appears', async () => {
    const setDraft = vi.fn()
    const other = binding('session-other', setDraft)
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession: vi.fn() },
      uiSession: { adapter: { current: { getSnapshot: () => other } } },
    }, { timeoutMs: 15, pollIntervalMs: 2 })

    const result = await executor.executeExact(command('clear'))

    expect(result).toMatchObject({ status: 'rejected', code: 'SESSION_TIMEOUT' })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('does not navigate or mutate after a command deadline', async () => {
    const openSession = vi.fn()
    const input = { draft: '', phase: 'plain' }
    const setDraft = vi.fn((value: string) => { input.draft = value })
    const exact = binding('session-target', setDraft, vi.fn(), input)
    const executor = new DshClientExactSessionExecutor({
      uiWorkspace: { openSession },
      uiSession: { adapter: { current: { getSnapshot: () => exact } } },
    })

    const result = await executor.executeExact(command('draft', 'late'))
    expect(result.status).toBe('applied')

    const expired = { ...command('draft', 'must not run'), expiresAt: new Date(Date.now() - 1).toISOString() }
    expect(await executor.executeExact(expired)).toMatchObject({ status: 'rejected', code: 'COMMAND_EXPIRED' })
    expect(openSession).not.toHaveBeenCalled()
    expect(setDraft).toHaveBeenCalledTimes(1)
  })

  describe('DSH 0.2.2 frozen submit (draft held in "sending" until the Host admits it)', () => {
    function sendingComposer(settleAfterMs: number, outcome: 'admitted' | 'refused' | 'pending') {
      const input = { draft: 'send me', phase: 'plain' }
      const submit = vi.fn(() => {
        input.phase = 'sending'
        if (outcome === 'pending') return
        setTimeout(() => {
          if (outcome === 'admitted') input.draft = ''
          input.phase = 'plain'
        }, settleAfterMs)
      })
      const exact = binding('session-target', vi.fn(), submit, input)
      const executor = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession: vi.fn() },
        uiSession: { adapter: { current: { getSnapshot: () => exact } } },
      }, { timeoutMs: 200, pollIntervalMs: 2 })
      return { executor, input, submit }
    }

    it('confirms submit only after the Host admits the prompt and the draft clears', async () => {
      const { executor, submit } = sendingComposer(20, 'admitted')
      expect(await executor.executeExact(command('submit'))).toEqual({ status: 'applied', actualActiveSessionId: 'session-target' })
      expect(submit).toHaveBeenCalledOnce()
    })

    it('reports a Host refusal when the composer returns to plain with the draft intact', async () => {
      const { executor, input } = sendingComposer(20, 'refused')
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'rejected', code: 'SUBMIT_REJECTED_BY_HOST' })
      expect(input.draft).toBe('send me')
    })

    it('treats a prompt still in flight at the deadline as submitted, to avoid a duplicate send', async () => {
      const { executor } = sendingComposer(0, 'pending')
      expect((await executor.executeExact(command('submit'))).status).toBe('applied')
    })

    it('refuses draft, clear and submit while a prompt is sending', async () => {
      const { executor, input, submit } = sendingComposer(0, 'pending')
      input.phase = 'sending'
      for (const next of [command('draft', 'x'), command('clear'), command('submit')]) {
        expect(await executor.executeExact(next)).toMatchObject({ status: 'rejected', code: 'COMPOSER_BUSY' })
      }
      expect(submit).not.toHaveBeenCalled()
    })

    it('reports an unknown outcome when submit rewrites the draft to other text', async () => {
      const input = { draft: 'send me', phase: 'plain' }
      const submit = vi.fn(() => { input.draft = 'something else' })
      const exact = binding('session-target', vi.fn(), submit, input)
      const executor = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession: vi.fn() },
        uiSession: { adapter: { current: { getSnapshot: () => exact } } },
      }, { timeoutMs: 30, pollIntervalMs: 2 })
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'unavailable', code: 'SUBMIT_OUTCOME_UNKNOWN' })
    })

    it('reports an unknown outcome when a future in-flight phase is still showing at the deadline', async () => {
      const input = { draft: 'send me', phase: 'plain' }
      const submit = vi.fn(() => { input.phase = 'awaiting-confirmation' })
      const exact = binding('session-target', vi.fn(), submit, input)
      const executor = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession: vi.fn() },
        uiSession: { adapter: { current: { getSnapshot: () => exact } } },
      }, { timeoutMs: 30, pollIntervalMs: 2 })
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'unavailable', code: 'SUBMIT_OUTCOME_UNKNOWN' })
    })

    it('still reports an unconfirmed submit when nothing changes at all', async () => {
      const input = { draft: 'send me', phase: 'plain' }
      const exact = binding('session-target', vi.fn(), vi.fn(), input)
      const executor = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession: vi.fn() },
        uiSession: { adapter: { current: { getSnapshot: () => exact } } },
      }, { timeoutMs: 30, pollIntervalMs: 2 })
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'rejected', code: 'SUBMIT_NOT_CONFIRMED' })
    })
  })

  describe('guards that keep later DSH releases from being driven blind', () => {
    function executorFor(input: { draft: string; phase: string }, overrides: Partial<UiSessionBinding> = {}) {
      const setDraft = vi.fn((value: string) => { input.draft = value })
      const submit = vi.fn(() => { input.draft = '' })
      const openSession = vi.fn()
      const exact = { ...binding('session-target', setDraft, submit, input), ...overrides }
      const executor = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession },
        uiSession: { adapter: { current: { getSnapshot: () => exact } } },
      }, { timeoutMs: 30, pollIntervalMs: 2 })
      return { executor, setDraft, submit, openSession }
    }

    it('never calls submit on an empty composer', async () => {
      const { executor, submit } = executorFor({ draft: '', phase: 'plain' })
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'rejected', code: 'SUBMIT_EMPTY_DRAFT' })
      expect(submit).not.toHaveBeenCalled()
    })

    it('refuses drafts and submits that would run a DSH slash command', async () => {
      for (const text of ['/compact', '  /goal stop']) {
        const { executor, setDraft } = executorFor({ draft: '', phase: 'plain' })
        expect(await executor.executeExact(command('draft', text))).toMatchObject({ status: 'rejected', code: 'SLASH_COMMAND_NOT_ALLOWED' })
        expect(setDraft).not.toHaveBeenCalled()
      }
      const typed = executorFor({ draft: '/compact', phase: 'plain' })
      expect(await typed.executor.executeExact(command('submit'))).toMatchObject({ status: 'rejected', code: 'SLASH_COMMAND_NOT_ALLOWED' })
      expect(typed.submit).not.toHaveBeenCalled()
      const mid = executorFor({ draft: '', phase: 'plain' })
      expect((await mid.executor.executeExact(command('draft', 'use a/b paths'))).status).toBe('applied')
    })

    it('submits only from a plain message, while draft and clear still work in command mode', async () => {
      const claimed = executorFor({ draft: 'send me', phase: 'claimed' })
      expect(await claimed.executor.executeExact(command('submit'))).toMatchObject({ status: 'rejected', code: 'COMPOSER_BUSY' })
      expect(claimed.submit).not.toHaveBeenCalled()
      expect((await claimed.executor.executeExact(command('clear'))).status).toBe('applied')
    })

    it('refuses an unknown composer phase before navigating or writing', async () => {
      const { executor, setDraft, openSession } = executorFor({ draft: '', phase: 'locked-by-review' })
      expect(await executor.executeExact(command('draft', 'hello'))).toMatchObject({ status: 'rejected', code: 'RUNTIME_CAPABILITY_MISSING' })
      expect(setDraft).not.toHaveBeenCalled()
      expect(openSession).not.toHaveBeenCalled()
    })

    it('refuses a binding whose key no longer equals its Session id, without navigating', async () => {
      const { executor, openSession } = executorFor({ draft: '', phase: 'plain' }, { key: 'session-target#2' })
      expect(await executor.executeExact(command('focus'))).toMatchObject({ status: 'rejected', code: 'RUNTIME_CAPABILITY_MISSING' })
      expect(openSession).not.toHaveBeenCalled()
    })

    it('navigates only to Sessions the Watch catalog may list, and waits out a catalog that is not ready', async () => {
      const openSession = vi.fn()
      const other = binding('session-other')
      const executorWith = (listing: 'listed' | 'unlisted' | 'pending') => new DshClientExactSessionExecutor({
        uiWorkspace: { openSession },
        uiSession: { adapter: { current: { getSnapshot: () => other } } },
        catalog: { lookup: () => listing },
      })
      expect(await executorWith('unlisted').executeExact(command('focus'))).toMatchObject({ status: 'rejected', code: 'SESSION_NOT_LISTED' })
      expect(await executorWith('pending').executeExact(command('focus'))).toMatchObject({ status: 'unavailable', code: 'CATALOG_NOT_READY' })
      expect(openSession).not.toHaveBeenCalled()

      const exact = binding('session-target')
      const visible = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession },
        uiSession: { adapter: { current: { getSnapshot: () => exact } } },
        catalog: { lookup: () => 'unlisted' },
      })
      expect((await visible.executeExact(command('focus'))).status).toBe('applied')
    })

    it('classifies catalog membership with the same rule as the Watch task list', () => {
      const ready = { phase: 'ready', ids: ['a', 'b', 'c'], byId: { a: {}, b: { origin: 'subagent' }, c: {} } }
      const workspaces = { phase: 'ready', state: 'idle', archivedSessionIds: ['c'] }
      expect(catalogLookup(ready, workspaces, 'a')).toBe('listed')
      expect(catalogLookup(ready, workspaces, 'b')).toBe('unlisted')
      expect(catalogLookup(ready, workspaces, 'c')).toBe('unlisted')
      expect(catalogLookup(ready, workspaces, 'missing')).toBe('unlisted')
      expect(catalogLookup({ ...ready, phase: 'pending' }, workspaces, 'a')).toBe('pending')
      expect(catalogLookup(ready, { ...workspaces, state: 'error' }, 'a')).toBe('pending')
    })

    it('treats the absent binding DSH publishes with no main-view Session as "no Session", and navigates', async () => {
      // Real 0.2.2-rc.5 shape: materializeAbsent() returns { key: undefined, hooks, keyedHooks, props }.
      const absent = { key: undefined, hooks: {}, keyedHooks: {}, props: {} }
      let current: unknown = absent
      const openSession = vi.fn((sessionId: string) => { current = binding(sessionId) })
      const uiSession = { adapter: { current: { getSnapshot: () => current as UiSessionBinding } } }
      expect(composerCapability(uiSession)).toBe('unobserved')
      const executor = new DshClientExactSessionExecutor({ uiWorkspace: { openSession }, uiSession })
      expect(await executor.executeExact(command('focus'))).toEqual({ status: 'applied', actualActiveSessionId: 'session-target' })
      expect(openSession).toHaveBeenCalledWith('session-target')
    })

    it('does not call submit for a whitespace-only draft', async () => {
      const { executor, submit } = executorFor({ draft: '  \n ', phase: 'plain' })
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'rejected', code: 'SUBMIT_EMPTY_DRAFT' })
      expect(submit).not.toHaveBeenCalled()
    })

    it('reports an unknown outcome, never a definite refusal, when the binding changes after submit', async () => {
      const input = { draft: 'send me', phase: 'plain' }
      let active: UiSessionBinding
      const submit = vi.fn(() => { input.phase = 'sending'; active = binding('session-target', vi.fn(), vi.fn(), input) })
      active = binding('session-target', vi.fn(), submit, input)
      const executor = new DshClientExactSessionExecutor({
        uiWorkspace: { openSession: vi.fn() },
        uiSession: { adapter: { current: { getSnapshot: () => active } } },
      }, { timeoutMs: 30, pollIntervalMs: 2 })
      expect(await executor.executeExact(command('submit'))).toMatchObject({ status: 'unavailable', code: 'SUBMIT_OUTCOME_UNKNOWN' })
      expect(submit).toHaveBeenCalledOnce()
    })
  })

  describe('capability report', () => {
    it('classifies the composer as ok, missing or unobserved', () => {
      const ok = binding('session-target')
      expect(composerCapability({ adapter: { current: { getSnapshot: () => ok } } })).toBe('ok')
      expect(composerCapability({ adapter: { current: { getSnapshot: () => null } } })).toBe('unobserved')
      const odd = binding('session-target', vi.fn(), vi.fn(), { draft: '', phase: 'new-phase' })
      expect(composerCapability({ adapter: { current: { getSnapshot: () => odd } } })).toBe('missing')
      const broken = { ...binding('session-target'), props: { sessionId: 'session-target', inputActions: {} } } as never
      expect(composerCapability({ adapter: { current: { getSnapshot: () => broken } } })).toBe('missing')
    })

    it('reports approvals as missing when a pending value carries an unknown field', () => {
      const known = { kind: 'approval', key: 'a', sessionId: 's', toolName: 't', callId: 'c', answerable: true, answer: async () => {} }
      expect(approvalCapability(new Map())).toBe('unobserved')
      expect(approvalCapability(new Map([['s', { pendingInteraction: known }]]))).toBe('ok')
      expect(approvalCapability(new Map([['s', { pendingInteraction: { ...known, scope: 'always' } }]]))).toBe('missing')
    })
  })
})
