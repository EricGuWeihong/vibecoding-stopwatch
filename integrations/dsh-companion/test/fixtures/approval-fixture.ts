import { expect, vi } from 'vitest'
import { DshPendingApprovalExecutor } from '../../src/client.js'
import type { ApprovalResponseCommand } from '../../src/protocol.js'

export const SESSION = '5e551011-0000-4000-8000-000000000001'
export const OTHER = '5e551012-0000-4000-8000-000000000002'

export function approvalFixture() {
  let answerable = true
  const pending = { kind: 'approval', key: 'approval:1', sessionId: SESSION, toolName: 'shell',
    callId: 'call-1', reason: 'Run this exact command', displayReason: { namespace: 'shell', key: 'approval' },
    get answerable() { return answerable },
    answer: vi.fn(async (_outcome: string) => { if (!answerable) throw Error('already settled'); answerable = false }) }
  const entries: any[] = [
    { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 3 } } },
    { type: 'event', event: { type: 'tool/call', seq: 4, data: { turn: 3, step: 2,
      callId: 'call-1', name: 'shell', arguments: '{"command":"echo 审批","cwd":"C:/work"}' } } },
  ]
  const row = { id: SESSION, displayTitle: 'Exact task', cwd: 'C:/work', origin: undefined }
  const list = { phase: 'ready', ids: [SESSION], byId: { [SESSION]: row } }
  const workspaces = { phase: 'ready', state: 'idle', archivedSessionIds: [] as string[] }
  const statuses = new Map<string, any>([[SESSION, { pendingInteraction: pending }]])
  let binding: any = { sessionId: SESSION, ctx: {}, eventSource: { getSnapshot: () => ({ entries }) } }
  const services: any = { sessions: { list: { getSnapshot: () => list }, binding: () => binding },
    workspaces: { list: { getSnapshot: () => workspaces } }, uiSession: { sessionStatus: { getSnapshot: () => statuses } } }
  const executor = new DshPendingApprovalExecutor(services, 'renderer-1', 1)
  const command = (): ApprovalResponseCommand => {
    const result = executor.observe(SESSION)
    expect(result.status).toBe('ok')
    return { ...result.approvals![0]!, protocolVersion: '2', commandId: 'choice-1', decision: 'allow' }
  }
  return { executor, services, pending, entries, row, list, workspaces, statuses, command,
    replaceBinding() { binding = { ...binding, ctx: {} } }, withdraw() { answerable = false } }
}
