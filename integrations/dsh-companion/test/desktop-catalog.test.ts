import { describe, expect, it } from 'vitest'
import { projectDesktopCatalog, type DesktopCatalog, type DesktopWorkspaceCatalog } from '../src/client.js'

function workspaces(overrides: Partial<DesktopWorkspaceCatalog> = {}): DesktopWorkspaceCatalog {
  return { archivedSessionIds: [], items: [], ...overrides }
}

describe('Official Desktop session catalog', () => {
  it('matches default sidebar visibility, keeping the selected blank and ordinary forks', () => {
    const ids = ['normal', 'fork', 'selected', 'blank', 'archived', 'subagent', 'gone']
    const byId: Record<string, DesktopCatalog['byId'][string]> = {}
    ids.filter(id => id !== 'gone').forEach((id, index) => { byId[id] = {
      id, displayTitle: id, blank: id === 'selected' || id === 'blank', updatedAt: Date.now() + index,
      running: false, ...(id === 'subagent' ? { origin: 'subagent' } : {}),
    } })
    const rows = projectDesktopCatalog({ ids, byId, phase: 'ready' },
      workspaces({ archivedSessionIds: ['archived'] }), 'selected')
    expect(rows.map(row => row.sessionId)).toEqual(['selected', 'fork', 'normal'])
  })
  it('uses live running status and bounds metadata without forwarding transcripts', () => {
    const row = { id: 'one', displayTitle: '语音测试'.repeat(600), blank: false, updatedAt: Date.now(), running: true }
    const rows = projectDesktopCatalog({ ids: ['one'], byId: { one: row }, phase: 'ready' }, workspaces(), undefined,
      new Map([['one', { running: false }]]))
    expect(rows[0]?.execution).toBe('idle')
    expect(rows[0]?.title.length).toBe(512)
    expect(Object.keys(rows[0]!)).toEqual(['sessionId', 'title', 'cwd', 'updatedAt', 'execution'])
  })
  it('marks why a task waits for the user and omits the field otherwise', () => {
    const cases: [string, Record<string, unknown> | undefined, boolean, string | undefined][] = [
      ['approval', { running: true, pendingInteraction: { kind: 'approval' } }, false, 'approval'],
      ['question', { running: true, pendingInteraction: { kind: 'question' } }, false, 'question'],
      ['plan', { running: true, pendingInteraction: { kind: 'plan-review' } }, false, 'plan-review'],
      ['future', { running: true, pendingInteraction: { kind: 'elicitation' } }, false, 'input'],
      ['kindless', { running: true, pendingInteraction: {} }, false, 'input'],
      ['app-authorization', { running: true, pendingInteraction: { kind: 'question', questions: [
        { id: 'q', question: 'Allow app?', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }] } }, false, 'approval'],
      ['mixed-authorization', { running: true, pendingInteraction: { kind: 'question', questions: [
        { id: 'a', question: 'Pick', options: [{ label: 'X' }] }, { id: 'b', question: 'Allow?', intent: { kind: 'approval' } }] } }, false, 'approval'],
      ['plan-intent', { running: true, pendingInteraction: { kind: 'question', questions: [
        { id: 'p', question: 'Plan?', intent: { kind: 'plan-review' } }] } }, false, 'question'],
      ['malformed-questions', { running: true, pendingInteraction: { kind: 'question', questions: 'nope' } }, false, 'question'],
      ['authorization-review', { running: false, pendingInteraction: { kind: 'question', review: [], questions: [
        { id: 'q', question: 'Allow app?', intent: { kind: 'approval' } }] }, completionUnread: false }, false, undefined],
      ['review-card', { running: false, pendingInteraction: { kind: 'question', review: [] }, completionUnread: false }, false, undefined],
      ['review-unread', { running: false, pendingInteraction: { kind: 'question', review: [] }, completionUnread: true }, false, 'reply'],
      ['pending-beats-unread', { running: false, pendingInteraction: { kind: 'question' }, completionUnread: true }, false, 'question'],
      ['unread', { running: false, completionUnread: true }, false, 'reply'],
      ['unread-running', { running: true, completionUnread: true }, false, undefined],
      ['unread-row-running', { running: undefined, completionUnread: true }, true, undefined],
      ['read', { running: false, completionUnread: false }, false, undefined],
      ['no-status', undefined, false, undefined],
    ]
    const throwing = { get kind(): string { throw new Error('torn down') } }
    cases.push(['throwing', { running: false, pendingInteraction: throwing }, false, 'input'])
    const byId: Record<string, DesktopCatalog['byId'][string]> = {}
    const statuses = new Map<string, any>()
    cases.forEach(([id, status, rowRunning], index) => {
      byId[id] = { id, displayTitle: id, blank: false, updatedAt: Date.now() - index, running: rowRunning }
      if (status) statuses.set(id, status)
    })
    const rows = projectDesktopCatalog({ ids: cases.map(([id]) => id), byId, phase: 'ready' }, workspaces(), undefined, statuses)
    for (const [id, , , waiting] of cases) {
      const row = rows.find(candidate => candidate.sessionId === id)!
      expect(row.waiting, id).toBe(waiting)
      if (waiting === undefined) expect(Object.keys(row), id).not.toContain('waiting')
    }
  })
  it('never lists a waiting subagent', () => {
    const rows = projectDesktopCatalog({ ids: ['child'], phase: 'ready', byId: { child: { id: 'child', displayTitle: 'child',
      blank: false, updatedAt: Date.now(), running: true, origin: 'subagent' } } }, workspaces(), undefined,
    new Map([['child', { running: true, pendingInteraction: { kind: 'question' } }]]))
    expect(rows).toEqual([])
  })
  it('shows the official Company Workspace on each associated task', () => {
    const row = { id: 'company-task', displayTitle: 'Prepare deployment', blank: false,
      updatedAt: Date.now(), running: false }
    const rows = projectDesktopCatalog({ ids: [row.id], byId: { [row.id]: row }, phase: 'ready' }, workspaces({
      items: [{ workspaceId: 'company', path: 'C:/Company/project', title: 'Company',
        sessionIds: [row.id] }],
    }))
    expect(rows[0]?.title).toBe('Company · Prepare deployment')
  })
  it('uses a bounded deployment basename only when an official Workspace title is absent', () => {
    const row = { id: 'deployment-task', displayTitle: 'Validate release', blank: false,
      updatedAt: Date.now(), running: false }
    const rows = projectDesktopCatalog({ ids: [row.id], byId: { [row.id]: row }, phase: 'ready' }, workspaces({
      items: [{ workspaceId: 'deployment', path: 'C:\\private\\AzureDeployment\\release-42', title: '   ',
        sessionIds: [row.id] }],
    }))
    expect(rows[0]?.title).toBe('release-42 · Validate release')
    expect(rows[0]?.title).not.toContain('private')
  })
})
