import { expect, vi } from 'vitest'
import { DshPendingQuestionExecutor } from '../../src/client.js'
import type { QuestionResponseCommand } from '../../src/protocol.js'
import { SESSION, OTHER } from './approval-fixture.js'

export { SESSION, OTHER }

/** Mirrors the own fields of the shipped PendingQuestion: methods on the prototype,
 * private state hidden, `subscribe`/`snapshot`/`getSnapshot` as own arrow fields. */
class FakePendingQuestion {
  readonly kind: 'question' | 'plan-review'
  readonly key: string
  readonly sessionId: string
  questions: any[]
  readonly callId: string | undefined
  review: unknown
  readonly dismissal: 'hide' | 'cancel'
  #state = { state: 'open', channel: 'waterfall', closed: false } as Record<string, unknown>
  subscribe = (_listener: () => void) => () => {}
  snapshot = () => this.#state
  getSnapshot = this.snapshot
  constructor(sessionId: string, questions: any[], callId: string | undefined, kind: 'question' | 'plan-review' = 'question') {
    this.sessionId = sessionId
    this.questions = questions
    this.kind = kind
    this.callId = callId
    this.review = undefined
    this.dismissal = callId === undefined ? 'cancel' : 'hide'
    this.key = `question:${sessionId}:${callId ?? 'unnamed'}`
  }
  setSnapshot(next: Record<string, unknown>) { this.#state = { ...this.#state, ...next } }
  answer(_batch: unknown): Promise<void> { return Promise.resolve() }
}

export function defaultQuestions(): any[] {
  return [
    { id: 'q1', header: '方案', question: '用哪种实现？', options: [
      { label: 'A (Recommended)', description: '最小改动' }, { label: 'B' }] },
    { id: 'q2', question: '要覆盖哪些平台？', multiSelect: true, options: [
      { label: 'Windows' }, { label: 'macOS' }, { label: 'Linux' }] },
  ]
}

export function questionFixture(questions: any[] = defaultQuestions(), kind: 'question' | 'plan-review' = 'question',
  callId = 'call_1') {
  const pending = new FakePendingQuestion(SESSION, questions, callId, kind)
  const answer = vi.fn(async (_batch: unknown) => {})
  // Prototype method in the shipped class; a stable own spy keeps identity checks meaningful.
  Object.defineProperty(pending, 'answer', { value: answer, enumerable: false, writable: true, configurable: true })
  const row = { id: SESSION, displayTitle: 'Exact task', cwd: 'C:/work', origin: undefined,
    blank: false, running: false, updatedAt: Date.now() }
  const list = { phase: 'ready', ids: [SESSION], byId: { [SESSION]: row } }
  const workspaces = { phase: 'ready', state: 'idle', archivedSessionIds: [] as string[] }
  const statuses = new Map<string, any>([[SESSION, { running: true, pendingInteraction: pending, completionUnread: false }]])
  let binding: any = { sessionId: SESSION, ctx: {}, eventSource: { getSnapshot: () => ({ entries: [] }) } }
  const services: any = { sessions: { list: { getSnapshot: () => list }, binding: () => binding },
    workspaces: { list: { getSnapshot: () => workspaces } }, uiSession: { sessionStatus: { getSnapshot: () => statuses } } }
  const executor = new DshPendingQuestionExecutor(services, 'renderer-1', 1)
  const observe = () => {
    const result = executor.observe(SESSION)
    expect(result.status).toBe('ok')
    expect(result.questions).toHaveLength(1)
    return result.questions![0]!
  }
  const command = (answers: { id: string; selected: string[] }[] = [
    { id: 'q1', selected: ['A (Recommended)'] }, { id: 'q2', selected: ['Windows', 'Linux'] }]): QuestionResponseCommand => {
    const { kind: _kind, answerable: _answerable, questions: _questions, ...identity } = observe()
    return { ...identity, protocolVersion: '2', commandId: 'answer-1', answers }
  }
  return { executor, services, pending, answer, row, list, workspaces, statuses, observe, command,
    replaceBinding() { binding = { ...binding, ctx: {} } } }
}
