import { afterEach, describe, expect, it } from 'vitest'
import { DshPendingApprovalExecutor } from '../src/client.js'
import { createCompanionServer } from '../src/server.js'
import { RendererRelayTransport } from '../src/transport.js'
import { APPROVALS_PATH, APPROVAL_RESPONSE_PATH, type ApprovalResponseCommand } from '../src/protocol.js'
import { approvalFixture, SESSION, OTHER } from './fixtures/approval-fixture.js'
import { decodeMessage, pairRenderer, randomToken, requestChallenge, signedFetch } from './fixtures/auth-client.js'

const TOKEN = randomToken()
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

async function mockDesktop() {
  const fixture = approvalFixture()
  const transport = new RendererRelayTransport({ approvals: true })
  const server = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16_384,
    maxDraftChars: 8_192, replayTtlMs: 60_000, maxReplayEntries: 16, transport, approvals: true })
  const address = await server.listen()
  const base = `http://127.0.0.1:${address.port}`
  const paired = await pairRenderer(address.port, transport.pairing.bootTicket)
  const socket = paired.socket
  const executor = new DshPendingApprovalExecutor(fixture.services, 'renderer-1', paired.generation)
  let hold = false
  let tamper = false
  let requests = 0
  socket.on('message', async data => {
    const message: any = decodeMessage(socket, data)
    if (message.type === 'approval.request') {
      requests++
      if (hold) return
      const result = message.operation === 'pending' ? executor.observe(message.sessionId) : await executor.respond(message.command)
      socket.send(JSON.stringify({ type: 'approval.result', protocolVersion: '2', rendererId: 'renderer-1',
        generation: message.generation, requestId: message.requestId,
        result: tamper ? { ...result, sessionId: OTHER } : result }))
    }
  })
  const get = (sessionId = SESSION, signWith = TOKEN, origin?: string) => signedFetch(base, TOKEN,
    `${APPROVALS_PATH}?sessionId=${sessionId}`, { signWith, ...(origin ? { headers: { origin } } : {}) })
  const command = async (): Promise<ApprovalResponseCommand> => {
    const response = await get(); expect(response.status).toBe(200)
    expect(response.proofValid).toBe(true)
    const result: any = response.json()
    return { ...result.approvals[0], protocolVersion: '2', commandId: 'choice-1', decision: 'allow' }
  }
  const post = (command: unknown, signWith = TOKEN, origin?: string) => signedFetch(base, TOKEN, APPROVAL_RESPONSE_PATH,
    { body: command, signWith, ...(origin ? { headers: { origin } } : {}) })
  cleanup.push(async () => { executor.disconnect(); socket.terminate(); await server.close() })
  return { ...fixture, transport, socket, base, get, post, command,
    hold() { hold = true }, tamper() { tamper = true }, get requests() { return requests } }
}

describe('authenticated approval HTTP + renderer + SDK integration (mock Desktop only)', () => {
  it('observes exact task then applies explicit allow once; duplicates never invoke the SDK again', async () => {
    const app = await mockDesktop(); const command = await app.command()
    expect((await app.post(command)).status).toBe(200)
    expect((await app.post({ ...command, commandId: 'duplicate' })).status).toBe(409)
    expect(app.pending.answer).toHaveBeenCalledExactlyOnceWith('allowed-once')
  })

  it('supports explicit deny without granting or changing policy', async () => {
    const app = await mockDesktop(); const command = await app.command()
    expect((await app.post({ ...command, decision: 'deny' })).status).toBe(200)
    expect(app.pending.answer).toHaveBeenCalledExactlyOnceWith('rejected')
  })

  it('rejects stale request, wrong task, changed context and generation', async () => {
    const app = await mockDesktop(); const command = await app.command()
    for (const invalid of [{ requestId: 'approval:replaced' }, { sessionId: OTHER }, { context: '{}' }, { generation: 2 }]) {
      expect((await app.post({ ...command, ...invalid })).status).not.toBe(200)
    }
    app.pending.reason = 'changed while displayed'
    expect((await app.post(command)).status).toBe(409)
    expect(app.pending.answer).not.toHaveBeenCalled()
  })

  it('requires a challenge proof, disallows browser HTTP origins and validates response bounds', async () => {
    const app = await mockDesktop(); const command = await app.command()
    const stranger = randomToken()
    expect((await app.get(SESSION, stranger)).status).toBe(401)
    expect((await app.get(SESSION, TOKEN, 'https://untrusted.example')).status).toBe(403)
    expect((await app.post(command, stranger)).status).toBe(401)
    expect((await app.post(command, TOKEN, 'dsh-app://app')).status).toBe(403)
    expect((await app.post({ ...command, decision: 'always' })).status).toBe(400)
    expect((await app.post({ ...command, context: 'x'.repeat(17_000) })).status).toBe(413)
    expect((await signedFetch(app.base, TOKEN, APPROVALS_PATH)).status).toBe(400)
    expect((await signedFetch(app.base, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION}&sessionId=${OTHER}`)).status).toBe(400)
    // The old static bearer header is refused on both approval endpoints.
    expect((await fetch(`${app.base}${APPROVALS_PATH}?sessionId=${SESSION}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(401)
    expect((await fetch(`${app.base}${APPROVAL_RESPONSE_PATH}`, { method: 'POST', body: JSON.stringify(command),
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } })).status).toBe(401)
    expect(app.pending.answer).not.toHaveBeenCalled()
  })

  it('cannot be self-approved by replaying or re-targeting a captured approval request', async () => {
    const app = await mockDesktop(); const command = await app.command()
    // An observer on loopback sees one signed "deny" and tries to turn it into "allow".
    const challenge = await requestChallenge(app.base, TOKEN)
    const deny = JSON.stringify({ ...command, decision: 'deny' })
    const flipped = await signedFetch(app.base, TOKEN, APPROVAL_RESPONSE_PATH,
      { body: { ...command, decision: 'allow' }, signedBody: deny, challenge })
    expect(flipped.status).toBe(401)
    // The failed attempt consumed the challenge, so the original cannot be sent late either.
    expect((await signedFetch(app.base, TOKEN, APPROVAL_RESPONSE_PATH, { body: deny, challenge })).status).toBe(401)
    // A proof for observing one task does not authorize answering it.
    expect((await signedFetch(app.base, TOKEN, APPROVAL_RESPONSE_PATH,
      { body: command, signedTarget: `${APPROVALS_PATH}?sessionId=${SESSION}`, signedBody: '' })).status).toBe(401)
    expect(app.pending.answer).not.toHaveBeenCalled()
  })

  it('does not accept a renderer result for another task', async () => {
    const app = await mockDesktop(); app.tamper()
    const response = await app.get()
    expect(response.status).toBe(503)
    expect(response.json()).toMatchObject({ error: { code: 'INVALID_APPROVAL_RESULT' } })
  })

  it('invalidates observations and outstanding RPCs on renderer disconnect', async () => {
    const app = await mockDesktop(); const command = await app.command()
    app.hold()
    const waiting = app.get()
    await expect.poll(() => app.requests).toBe(2)
    app.socket.close()
    expect((await waiting).status).toBe(503)
    await expect.poll(() => app.transport.rendererConnected).toBe(false)
    expect((await app.post(command)).status).toBe(503)
    expect(app.pending.answer).not.toHaveBeenCalled()
  })

  it('bounds timeouts and pending queue without retrying a decision', async () => {
    const app = await mockDesktop(); app.hold()
    const waiting = app.get()
    const response = await waiting
    expect(response.status).toBe(503)
    expect(response.json()).toMatchObject({ error: { code: 'APPROVAL_ACK_TIMEOUT' } })
    expect(app.pending.answer).not.toHaveBeenCalled()
  })
})
