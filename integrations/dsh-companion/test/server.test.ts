import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { CHALLENGE_TTL_MS, ChallengeAuthenticator, MAX_CHALLENGES_PER_CONNECTION, MAX_OUTSTANDING_CHALLENGES, deriveAuthKey,
  requestProof as hostRequestProof, responseProof as hostResponseProof, serverProof as hostServerProof } from '../src/auth.js'
import type { CommandExecutionResult } from '../src/execution.js'
import {
  APPROVALS_PATH,
  AUTH_CHALLENGE_PATH,
  BASELINE_RUNTIME,
  COMMAND_PATH,
  COMPANION_VERSION,
  HEALTH_PATH,
  PROTOCOL_VERSION,
  SESSIONS_PATH,
  type CompanionCommand,
  type CompanionHealthResponse,
  type CompanionResponse,
} from '../src/protocol.js'
import { createCompanionServer, listenWithRetry, type CompanionServer, type ListenFailure } from '../src/server.js'
import type { HostToClientTransport } from '../src/transport.js'
import { randomToken, requestChallenge, requestProof, signedFetch, type SignedResponse } from './fixtures/auth-client.js'

const TOKEN = randomToken()
const SESSION_ID = '5e551011-0000-4000-8000-000000000001'
const OTHER_SESSION_ID = '5e551012-0000-4000-8000-000000000002'

class RecordingTransport implements HostToClientTransport {
  readonly name = 'recording-transport'
  readonly exactSessionGuard = true as const
  calls = 0

  constructor(
    private readonly result: CommandExecutionResult,
    readonly rendererConnected = false,
    readonly sessionSnapshot: HostToClientTransport['sessionSnapshot'] = null,
  ) {}

  get snapshotStatus(): NonNullable<HostToClientTransport['snapshotStatus']> {
    return {
      fresh: this.rendererConnected && this.sessionSnapshot !== null,
      lastSnapshotAt: this.sessionSnapshot?.sampledAt ?? null,
      snapshotAgeMs: this.sessionSnapshot ? 0 : null,
    }
  }

  async executeExact(_command: CompanionCommand): Promise<CommandExecutionResult> {
    this.calls += 1
    return this.result
  }
}

const openServers: CompanionServer[] = []

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()))
})

async function start(transport: HostToClientTransport, maxRequestBytes = 16_384): Promise<string> {
  const server = createCompanionServer({
    port: 0,
    token: TOKEN,
    maxRequestBytes,
    maxDraftChars: 8_192,
    replayTtlMs: 60_000,
    maxReplayEntries: 16,
    transport,
  })
  openServers.push(server)
  const address = await server.listen()
  expect(address.host).toBe('127.0.0.1')
  return `http://${address.host}:${address.port}${COMMAND_PATH}`
}

function baseOf(commandUrl: string): string {
  return commandUrl.replace(COMMAND_PATH, '')
}

function health(commandUrl: string): Promise<SignedResponse> {
  return signedFetch(baseOf(commandUrl), TOKEN, HEALTH_PATH)
}

function command(overrides: Partial<CompanionCommand> = {}): CompanionCommand {
  return {
    protocolVersion: PROTOCOL_VERSION,
    commandId: 'command-1',
    expiresAt: new Date(Date.now() + 10_000).toISOString(),
    sessionId: SESSION_ID,
    operation: 'focus',
    ...overrides,
  }
}

async function post(url: string, body: unknown, signWith = TOKEN): Promise<SignedResponse> {
  return signedFetch(baseOf(url), TOKEN, COMMAND_PATH, { body, signWith })
}

describe('companion server', () => {
  it('reports authenticated renderer health without executing a command', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: SESSION_ID,
    }, true, {
      sampledAt: new Date().toISOString(), ready: true, sessions: [],
    })
    const url = await start(adapter)

    const response = await health(url)
    const body = response.json() as CompanionHealthResponse

    expect(response.status).toBe(200)
    expect(response.proofValid).toBe(true)
    expect(body).toMatchObject({ protocolVersion: PROTOCOL_VERSION, status: 'ready',
      rendererConnected: true, snapshotFresh: true, companionVersion: COMPANION_VERSION,
      listener: { failedAttempts: 0, lastErrorCode: null } })
    expect(Number.isFinite(Date.parse(body.startedAt))).toBe(true)
    expect(adapter.calls).toBe(0)
  })

  it('reports the running and baseline DSH versions and renderer capabilities without gating readiness', async () => {
    const adapter = Object.assign(new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }, true,
      { sampledAt: new Date().toISOString(), ready: true, sessions: [] }),
    { capabilities: { composer: 'missing' as const, approvals: 'unobserved' as const, questions: 'ok' as const } })
    const server = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16_384, maxDraftChars: 8_192,
      replayTtlMs: 60_000, maxReplayEntries: 16, transport: adapter, runtimeVersion: '0.2.3-rc.1' })
    openServers.push(server)
    const address = await server.listen()
    const response = await signedFetch(`http://${address.host}:${address.port}`, TOKEN, HEALTH_PATH)
    expect(response.status).toBe(200)
    expect(response.json()).toMatchObject({ status: 'ready', runtimeVersion: '0.2.3-rc.1',
      baselineRuntime: BASELINE_RUNTIME, capabilities: { composer: 'missing', approvals: 'unobserved', questions: 'ok' } })

    const unknown = await start(new RecordingTransport({ status: 'unavailable', actualActiveSessionId: null }))
    expect((await health(unknown)).json())
      .toMatchObject({ runtimeVersion: null, baselineRuntime: BASELINE_RUNTIME, capabilities: null })
  })

  it('answers question endpoints with 503 when the transport has no question API', async () => {
    const url = await start(new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }))
    const base = url.replace(COMMAND_PATH, '')
    const listed = await signedFetch(base, TOKEN, `/v1/questions?sessionId=${SESSION_ID}`)
    expect(listed.status).toBe(503)
    expect(listed.proofValid).toBe(true)
    expect(listed.json()).toMatchObject({ error: { code: 'QUESTION_ADAPTER_UNAVAILABLE' } })
    expect((await fetch(`${base}/v1/questions?sessionId=${SESSION_ID}`)).status).toBe(401)
    expect((await fetch(`${base}/v1/questions?sessionId=${SESSION_ID}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(401)
    expect((await signedFetch(base, TOKEN, '/v1/questions/other')).status).toBe(404)
  })

  it('reports degraded health when no renderer is connected', async () => {
    const adapter = new RecordingTransport({ status: 'unavailable', actualActiveSessionId: null })
    const url = await start(adapter)

    const response = await health(url)
    const body = response.json() as CompanionHealthResponse

    expect(response.status).toBe(503)
    expect(response.proofValid).toBe(true)
    expect(body).toMatchObject({ protocolVersion: PROTOCOL_VERSION, status: 'degraded',
      rendererConnected: false, snapshotFresh: false })
    expect(Number.isFinite(Date.parse(body.startedAt))).toBe(true)
  })

  it('rejects a proof made with another token before processing a command', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: SESSION_ID,
    })
    const url = await start(adapter)

    const response = await post(url, command(), randomToken())

    expect(response.status).toBe(401)
    expect(response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    // An unauthenticated answer carries no proof at all.
    expect(response.headers.get('x-vibecoding-proof')).toBeNull()
    expect(adapter.calls).toBe(0)
  })

  it('no longer accepts the token as a bearer credential and says how to fix it', async () => {
    const adapter = new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }, true,
      { sampledAt: new Date().toISOString(), ready: true, sessions: [] })
    const url = await start(adapter)
    for (const [method, path] of [['GET', HEALTH_PATH], ['GET', SESSIONS_PATH], ['POST', COMMAND_PATH],
      ['GET', `${APPROVALS_PATH}?sessionId=${SESSION_ID}`]] as const) {
      const response = await fetch(`${baseOf(url)}${path}`, { method,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(command()) } : {}) })
      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toBe('VibeCoding-HMAC-SHA256')
      expect(await response.json()).toMatchObject({ error: { code: 'AUTH_SCHEME_UNSUPPORTED' } })
    }
    expect((await fetch(`${baseOf(url)}${HEALTH_PATH}`)).status).toBe(401)
    expect(adapter.calls).toBe(0)
  })

  it('proves knowledge of the token in the challenge without revealing it', async () => {
    const url = await start(new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }))
    const challenge = await requestChallenge(baseOf(url), TOKEN)
    expect(challenge.serverProofValid).toBe(true)
    expect(challenge.raw).toMatchObject({ protocolVersion: PROTOCOL_VERSION, scheme: 'hmac-sha256-v1',
      companionVersion: COMPANION_VERSION, expiresInMs: CHALLENGE_TTL_MS })
    expect(Object.keys(challenge.raw).sort()).toEqual(['challengeId', 'companionVersion', 'expiresInMs',
      'protocolVersion', 'scheme', 'serverNonce', 'serverProof'])
    expect(JSON.stringify(challenge.raw)).not.toContain(TOKEN)
    // A party that does not hold the token cannot tell a valid proof from noise.
    expect((await requestChallenge(baseOf(url), randomToken())).serverProofValid).toBe(false)
    const again = await requestChallenge(baseOf(url), TOKEN)
    expect(again.serverNonce).not.toBe(challenge.serverNonce)
    expect(again.challengeId).not.toBe(challenge.challengeId)
  })

  it('validates challenge requests and keeps browsers away from the endpoint', async () => {
    const url = await start(new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }))
    const ask = (body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
      fetch(`${baseOf(url)}${AUTH_CHALLENGE_PATH}`, { method, headers: { 'content-type': 'application/json', ...headers },
        ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) })
    const clientNonce = randomToken()
    expect((await ask({ protocolVersion: PROTOCOL_VERSION, clientNonce })).status).toBe(200)
    expect((await ask({ protocolVersion: PROTOCOL_VERSION, clientNonce }, { origin: 'https://untrusted.example' })).status).toBe(403)
    expect((await ask({ protocolVersion: '1', clientNonce })).status).toBe(400)
    expect((await ask({ protocolVersion: PROTOCOL_VERSION, clientNonce: 'short' })).status).toBe(400)
    expect((await ask({ protocolVersion: PROTOCOL_VERSION, clientNonce, extra: true })).status).toBe(400)
    expect((await ask('not json')).status).toBe(400)
    expect((await ask({ protocolVersion: PROTOCOL_VERSION, clientNonce, pad: 'x'.repeat(600) })).status).toBe(413)
    expect((await ask(undefined, {}, 'GET')).status).toBe(405)
  })

  it('accepts each challenge for exactly one request', async () => {
    const adapter = new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID })
    const url = await start(adapter)
    const challenge = await requestChallenge(baseOf(url), TOKEN)
    const first = await signedFetch(baseOf(url), TOKEN, COMMAND_PATH, { body: command(), challenge })
    expect(first.status).toBe(200)
    expect(first.proofValid).toBe(true)
    // Replaying the captured request, byte for byte, is refused.
    const replay = await signedFetch(baseOf(url), TOKEN, COMMAND_PATH, { body: command(), challenge })
    expect(replay.status).toBe(401)
    expect(adapter.calls).toBe(1)
    // A failed attempt burns the challenge too: no second guess against the same nonce.
    const burned = await requestChallenge(baseOf(url), TOKEN)
    expect((await signedFetch(baseOf(url), TOKEN, COMMAND_PATH, { body: command({ commandId: 'command-2' }),
      challenge: burned, signWith: randomToken() })).status).toBe(401)
    expect((await signedFetch(baseOf(url), TOKEN, COMMAND_PATH, { body: command({ commandId: 'command-2' }),
      challenge: burned })).status).toBe(401)
    expect(adapter.calls).toBe(1)
  })

  it('binds the proof to the method, the request target and the body', async () => {
    const adapter = new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }, true,
      { sampledAt: new Date().toISOString(), ready: true, sessions: [] })
    const url = await start(adapter)
    const base = baseOf(url)
    const body = JSON.stringify(command())
    // Signed for another body (a different draft or decision).
    expect((await signedFetch(base, TOKEN, COMMAND_PATH, { body,
      signedBody: JSON.stringify(command({ operation: 'submit' })) })).status).toBe(401)
    // Signed for another endpoint.
    expect((await signedFetch(base, TOKEN, COMMAND_PATH, { body, signedTarget: '/v1/approvals/respond' })).status).toBe(401)
    expect((await signedFetch(base, TOKEN, `${APPROVALS_PATH}?sessionId=${OTHER_SESSION_ID}`,
      { signedTarget: `${APPROVALS_PATH}?sessionId=${SESSION_ID}` })).status).toBe(401)
    // Signed as GET, sent as POST.
    const challenge = await requestChallenge(base, TOKEN)
    const asGet = requestProof(TOKEN, challenge, 'GET', COMMAND_PATH, body)
    expect((await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json',
      authorization: `VibeCoding-HMAC-SHA256 challenge=${challenge.challengeId}, proof=${asGet}` } })).status).toBe(401)
    expect(adapter.calls).toBe(0)
  })

  it('signs every answer to an authenticated request, including errors', async () => {
    const adapter = new RecordingTransport({ status: 'rejected', actualActiveSessionId: OTHER_SESSION_ID,
      code: 'SESSION_MISMATCH', message: 'requested session is not active' })
    const url = await start(adapter)
    const base = baseOf(url)
    const answers = [
      await post(url, command()), // 409
      await signedFetch(base, TOKEN, COMMAND_PATH, { method: 'GET' }), // 405
      await signedFetch(base, TOKEN, COMMAND_PATH, { body: 'not json' }), // 400
      await signedFetch(base, TOKEN, SESSIONS_PATH), // 503
      await signedFetch(base, TOKEN, `${APPROVALS_PATH}?sessionId=nope`), // 400
    ]
    // The approval endpoint is switched off in this server; its refusal is signed like any other answer.
    expect(answers.map((answer) => answer.status)).toEqual([409, 405, 400, 503, 403])
    expect(answers.every((answer) => answer.proofValid)).toBe(true)
    // The proof is over the exact bytes: it does not verify under another token.
    expect((await signedFetch(base, TOKEN, HEALTH_PATH)).headers.get('x-vibecoding-proof')).toMatch(/^[A-Za-z0-9_-]{43}$/u)
  })

  it('keeps the approval endpoints closed unless they are switched on, with a signed refusal', async () => {
    class ApprovalTransport extends RecordingTransport {
      approvalCalls = 0
      async pendingApprovals(sessionId: string) { this.approvalCalls += 1; return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok' as const, approvals: [] } }
      async respondApproval(command: { sessionId: string; commandId: string }) {
        this.approvalCalls += 1
        return { protocolVersion: PROTOCOL_VERSION, sessionId: command.sessionId, commandId: command.commandId, status: 'ok' as const }
      }
    }
    const body = { protocolVersion: PROTOCOL_VERSION, commandId: 'choice-1', decision: 'allow', observationId: 'ticket-1',
      requestId: 'approval:1', sessionId: SESSION_ID, rendererId: 'renderer-1', generation: 1,
      expiresAt: new Date(Date.now() + 10_000).toISOString(), context: '{}' }
    const serve = async (approvals: boolean | undefined) => {
      const transport = new ApprovalTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }, true,
        { sampledAt: new Date().toISOString(), ready: true, sessions: [] })
      const server = createCompanionServer({ port: 0, token: TOKEN, maxRequestBytes: 16_384, maxDraftChars: 8_192,
        replayTtlMs: 60_000, maxReplayEntries: 16, transport, ...(approvals === undefined ? {} : { approvals }) })
      openServers.push(server)
      const address = await server.listen()
      return { transport, base: `http://127.0.0.1:${address.port}` }
    }
    for (const setting of [undefined, false]) {
      const { transport, base } = await serve(setting)
      const observe = await signedFetch(base, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION_ID}`)
      const answer = await signedFetch(base, TOKEN, '/v1/approvals/respond', { body })
      for (const refusal of [observe, answer]) {
        expect(refusal.status).toBe(403)
        expect(refusal.proofValid).toBe(true)
        expect(refusal.json()).toMatchObject({ protocolVersion: PROTOCOL_VERSION, error: { code: 'APPROVALS_DISABLED' } })
      }
      // The renderer is never asked.
      expect(transport.approvalCalls).toBe(0)
      expect(((await signedFetch(base, TOKEN, HEALTH_PATH)).json() as CompanionHealthResponse).approvalsEnabled).toBe(false)
      // An unauthenticated caller learns nothing about the setting.
      expect((await fetch(`${base}${APPROVALS_PATH}?sessionId=${SESSION_ID}`)).status).toBe(401)
    }
    const { transport, base } = await serve(true)
    expect((await signedFetch(base, TOKEN, `${APPROVALS_PATH}?sessionId=${SESSION_ID}`)).status).toBe(200)
    expect((await signedFetch(base, TOKEN, '/v1/approvals/respond', { body })).status).toBe(200)
    expect(transport.approvalCalls).toBe(2)
    expect(((await signedFetch(base, TOKEN, HEALTH_PATH)).json() as CompanionHealthResponse).approvalsEnabled).toBe(true)
  })

  it('refuses placeholder tokens at construction', () => {
    const transport = new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID })
    for (const token of ['x'.repeat(43), 'ab'.repeat(22), 'short']) {
      expect(() => createCompanionServer({ port: 0, token, maxRequestBytes: 16_384, maxDraftChars: 8_192,
        replayTtlMs: 60_000, maxReplayEntries: 16, transport })).toThrow(/random/u)
    }
  })

  it('fails closed and echoes session identity when the adapter is unavailable', async () => {
    const adapter = new RecordingTransport({
      status: 'unavailable',
      actualActiveSessionId: null,
      code: 'ADAPTER_UNAVAILABLE',
      message: 'not implemented',
    })
    const url = await start(adapter)

    const response = await post(url, command())
    const body = await response.json() as CompanionResponse

    expect(response.status).toBe(503)
    expect(body).toMatchObject({
      commandId: 'command-1',
      requested: { sessionId: SESSION_ID, operation: 'focus' },
      actual: { activeSessionId: null },
      status: 'unavailable',
      replayed: false,
    })
  })

  it('fails closed on an exact-session mismatch', async () => {
    const adapter = new RecordingTransport({
      status: 'rejected',
      actualActiveSessionId: OTHER_SESSION_ID,
      code: 'SESSION_MISMATCH',
      message: 'requested session is not active',
    })
    const url = await start(adapter)

    const response = await post(url, command({ operation: 'clear' }))
    const body = await response.json() as CompanionResponse

    expect(response.status).toBe(409)
    expect(body.actual.activeSessionId).toBe(OTHER_SESSION_ID)
    expect(body.status).toBe('rejected')
  })

  it('executes an identical commandId once and marks the replay', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: SESSION_ID,
    })
    const url = await start(adapter)
    const request = command({ operation: 'draft', text: 'hello' })

    const first = await post(url, request)
    const second = await post(url, request)
    const firstBody = first.json() as CompanionResponse
    const secondBody = second.json() as CompanionResponse

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(firstBody.replayed).toBe(false)
    expect(secondBody.replayed).toBe(true)
    expect(adapter.calls).toBe(1)
  })

  it('rejects commandId reuse with a changed payload', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: SESSION_ID,
    })
    const url = await start(adapter)

    await post(url, command({ operation: 'focus' }))
    const conflict = await post(url, command({ operation: 'submit' }))
    const body = conflict.json() as CompanionResponse

    expect(conflict.status).toBe(409)
    expect(body.error?.code).toBe('COMMAND_ID_CONFLICT')
    expect(adapter.calls).toBe(1)
  })

  it('rejects oversized JSON before adapter execution', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: SESSION_ID,
    })
    const url = await start(adapter, 1_024)

    const response = await post(url, command({ operation: 'draft', text: 'x'.repeat(2_000) }))

    expect(response.status).toBe(413)
    expect(adapter.calls).toBe(0)
  })

  it('rejects non-DSH session IDs and reserved editor placeholders', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: SESSION_ID,
    })
    const url = await start(adapter)

    expect((await post(url, command({ sessionId: 'local_session_1' }))).status).toBe(400)
    expect((await post(url, command({ operation: 'draft', text: 'bad\uFFFCtext' }))).status).toBe(400)
    expect((await post(url, command({ expiresAt: new Date(Date.now() - 1).toISOString() }))).status).toBe(400)
    expect(adapter.calls).toBe(0)
  })

  it('rejects an adapter that reports success for another active session', async () => {
    const adapter = new RecordingTransport({
      status: 'applied',
      actualActiveSessionId: OTHER_SESSION_ID,
    })
    const url = await start(adapter)

    const response = await post(url, command())
    const body = response.json() as CompanionResponse

    expect(response.status).toBe(503)
    expect(body.error?.code).toBe('ADAPTER_CONTRACT_VIOLATION')
    expect(body.actual.activeSessionId).toBe(OTHER_SESSION_ID)
  })
})

describe('challenge authenticator', () => {
  it('matches the published test vectors shared with the Bridge', () => {
    // Same public inputs and expected MACs as bridge/test/dsh-companion-auth.test.ts.
    const digest = (label: string) => createHash('sha256').update(label).digest()
    const key = deriveAuthKey(digest('vibecoding test vector token').toString('base64url'))
    const exchange = {
      challengeId: digest('vibecoding test vector challenge').subarray(0, 16).toString('base64url'),
      clientNonce: digest('vibecoding test vector client nonce').toString('base64url'),
      serverNonce: digest('vibecoding test vector server nonce').toString('base64url'),
    }
    const body = Buffer.from('{"protocolVersion":"2","text":"\u6d4b\u8bd5"}', 'utf8')
    expect(key.toString('hex')).toBe('20e48237c6fb0787f8f35f665491bdcb1405842551d56f65f0dfcab79197e4ee')
    expect(hostServerProof(key, exchange)).toBe('BZ97d1afhJWaBz_iErZqJRiQiEHkDZPMdSvndBBFEgY')
    expect(hostRequestProof(key, exchange, 'GET', '/v1/approvals?sessionId=00000000-0000-4000-8000-000000000001', Buffer.alloc(0)))
      .toBe('jBr8hapM_XtjllpjVNbHUKJo5EInXIIMT_me1DluSpA')
    expect(hostRequestProof(key, exchange, 'post', '/v1/command', body)).toBe('qN0kCqj9Dp7J3AKQcrTfNT34yGYZU-3x7yy3kCWwMP0')
    expect(hostResponseProof(key, exchange, 200, body)).toBe('Raq95y4ZOugLfYvx4bB81n64yMVUiyjSVt9zuOgOoY4')
  })

  it('expires challenges and bounds the outstanding table', () => {
    const authenticator = new ChallengeAuthenticator(TOKEN)
    const now = 1_000_000
    const nonce = randomToken()
    const issued = authenticator.issue(nonce, now)!
    const header = (challengeId: string, proof: string) => `VibeCoding-HMAC-SHA256 challenge=${challengeId}, proof=${proof}`
    const proofFor = (challenge: { challengeId: string; serverNonce: string }) => requestProof(TOKEN,
      { ...challenge, clientNonce: nonce, serverProof: '', serverProofValid: true, raw: {} }, 'GET', HEALTH_PATH, '')
    expect(authenticator.verify(header(issued.challengeId, proofFor(issued)), 'GET', HEALTH_PATH, Buffer.alloc(0),
      now + CHALLENGE_TTL_MS)).toBeNull()
    const fresh = authenticator.issue(nonce, now)!
    expect(authenticator.verify(header(fresh.challengeId, proofFor(fresh)), 'GET', HEALTH_PATH, Buffer.alloc(0),
      now + CHALLENGE_TTL_MS - 1)).not.toBeNull()

    const oldest = authenticator.issue(nonce, now)!
    for (let count = 0; count < MAX_OUTSTANDING_CHALLENGES * 3; count += 1) authenticator.issue(nonce, now)
    expect(authenticator.outstanding).toBe(MAX_OUTSTANDING_CHALLENGES)
    // Flooding evicts the oldest entries instead of refusing new clients.
    expect(authenticator.verify(header(oldest.challengeId, proofFor(oldest)), 'GET', HEALTH_PATH, Buffer.alloc(0), now)).toBeNull()
    const newest = authenticator.issue(nonce, now)!
    expect(authenticator.verify(header(newest.challengeId, proofFor(newest)), 'GET', HEALTH_PATH, Buffer.alloc(0), now)).not.toBeNull()
    authenticator.issue(nonce, now + CHALLENGE_TTL_MS)
    expect(authenticator.outstanding).toBe(1)
  })

  it('lets one connection hold only two unused challenges, without touching other connections', () => {
    const authenticator = new ChallengeAuthenticator(TOKEN)
    const nonce = randomToken()
    const header = (challenge: { challengeId: string; serverNonce: string }) => `VibeCoding-HMAC-SHA256 challenge=${challenge.challengeId}, proof=${
      requestProof(TOKEN, { ...challenge, clientNonce: nonce, serverProof: '', serverProofValid: true, raw: {} }, 'GET', HEALTH_PATH, '')}`
    const usable = (challenge: { challengeId: string; serverNonce: string }) =>
      authenticator.verify(header(challenge), 'GET', HEALTH_PATH, Buffer.alloc(0)) !== null
    const greedy = {}
    const other = authenticator.issue(nonce, Date.now(), {})!
    const mine = Array.from({ length: 50 }, () => authenticator.issue(nonce, Date.now(), greedy)!)
    expect(MAX_CHALLENGES_PER_CONNECTION).toBe(2)
    expect(authenticator.outstanding).toBe(3)
    expect(usable(mine[0]!)).toBe(false)
    expect(usable(mine[47]!)).toBe(false)
    expect(usable(mine[48]!)).toBe(true)
    expect(usable(mine[49]!)).toBe(true)
    // Fifty requests on one connection did not push the other connection's challenge out.
    expect(usable(other)).toBe(true)
  })

  it('applies that limit to a real connection that keeps asking', async () => {
    const url = await start(new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }, true,
      { sampledAt: new Date().toISOString(), ready: true, sessions: [] }))
    const nonce = randomToken()
    // One TCP connection, three challenge requests one after another.
    const socket = connect(Number(new URL(url).port), '127.0.0.1')
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
    const ask = () => new Promise<{ challengeId: string; serverNonce: string }>((resolve, reject) => {
      const body = JSON.stringify({ protocolVersion: PROTOCOL_VERSION, clientNonce: nonce })
      let received = ''
      const onData = (chunk: Buffer) => {
        received += chunk.toString('utf8')
        const split = received.indexOf('\r\n\r\n')
        const length = Number(/content-length: (\d+)/iu.exec(received)?.[1])
        if (split < 0 || !Number.isFinite(length) || Buffer.byteLength(received.slice(split + 4)) < length) return
        socket.off('data', onData)
        try { resolve(JSON.parse(received.slice(split + 4))) } catch (error) { reject(error) }
      }
      socket.on('data', onData)
      socket.write(`POST ${AUTH_CHALLENGE_PATH} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\n` +
        `content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    })
    try {
      const challenges = [await ask(), await ask(), await ask()]
      const use = (challenge: { challengeId: string; serverNonce: string }) => signedFetch(baseOf(url), TOKEN, HEALTH_PATH,
        { challenge: { ...challenge, clientNonce: nonce, serverProof: '', serverProofValid: true, raw: {} } })
      // Its own oldest challenge was dropped; the two newest are usable.
      expect((await use(challenges[0]!)).status).toBe(401)
      expect((await use(challenges[1]!)).status).toBe(200)
      expect((await use(challenges[2]!)).status).toBe(200)
    } finally {
      socket.destroy()
    }
  })

  it('closes connections that send nothing, and keeps serving while they are open', async () => {
    const url = await start(new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }, true,
      { sampledAt: new Date().toISOString(), ready: true, sessions: [] }))
    const port = Number(new URL(url).port)
    // More idle sockets than the earlier cap of 64 allowed in total.
    const idle = await Promise.all(Array.from({ length: 100 }, () => new Promise<{ closedAfterMs: Promise<number> }>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1')
      const opened = Date.now()
      socket.once('error', reject)
      socket.once('connect', () => {
        socket.removeListener('error', reject)
        socket.on('error', () => {})
        resolve({ closedAfterMs: new Promise((done) => socket.once('close', () => done(Date.now() - opened))) })
      })
    })))
    // The Bridge is served while all of them are parked.
    expect((await health(url)).status).toBe(200)
    const lifetimes = await Promise.all(idle.map((entry) => entry.closedAfterMs))
    expect(Math.max(...lifetimes)).toBeLessThan(4_500)
    expect(Math.min(...lifetimes)).toBeGreaterThanOrEqual(1_500)
    expect((await health(url)).status).toBe(200)
  }, 15_000)

  it('rejects malformed authorization headers and nonces', () => {
    const authenticator = new ChallengeAuthenticator(TOKEN)
    for (const nonce of [undefined, 7, '', 'x'.repeat(42), 'x'.repeat(44), `${'x'.repeat(42)}+`]) {
      expect(authenticator.issue(nonce)).toBeNull()
    }
    for (const header of [undefined, '', `Bearer ${TOKEN}`, 'VibeCoding-HMAC-SHA256', 'VibeCoding-HMAC-SHA256 challenge=a, proof=b',
      `VibeCoding-HMAC-SHA256 challenge=${'a'.repeat(22)}, proof=${'b'.repeat(43)}, extra=1`]) {
      expect(authenticator.verify(header, 'GET', HEALTH_PATH, Buffer.alloc(0))).toBeNull()
    }
  })
})

describe('listener retry', () => {
  it('reports a busy port, keeps retrying and binds once the port is free', async () => {
    const blocker = createTcpServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as AddressInfo).port
    const adapter = new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID })
    const server = createCompanionServer({ port, token: TOKEN, maxRequestBytes: 16_384, maxDraftChars: 8_192,
      replayTtlMs: 60_000, maxReplayEntries: 16, transport: adapter })
    openServers.push(server)
    const failures: ListenFailure[] = []
    const listening = listenWithRetry(server, { delaysMs: [20, 40], onFailure: (failure) => {
      failures.push(failure)
      if (failures.length === 3) blocker.close()
    } })
    const address = await listening
    expect(address.port).toBe(port)
    expect(failures.length).toBeGreaterThanOrEqual(3)
    expect(failures.slice(0, 3)).toEqual([
      { attempt: 1, code: 'EADDRINUSE', retryInMs: 20 },
      { attempt: 2, code: 'EADDRINUSE', retryInMs: 40 },
      { attempt: 3, code: 'EADDRINUSE', retryInMs: 40 },
    ])
    // The earlier failures stay visible in health after recovery.
    const report = (await signedFetch(`http://127.0.0.1:${port}`, TOKEN, HEALTH_PATH)).json() as CompanionHealthResponse
    expect(report.listener.failedAttempts).toBe(failures.length)
    expect(report.listener.lastErrorCode).toBe('EADDRINUSE')
  })

  it('stops retrying when the plugin is disposed', async () => {
    const blocker = createTcpServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    try {
      const server = createCompanionServer({ port: (blocker.address() as AddressInfo).port, token: TOKEN,
        maxRequestBytes: 16_384, maxDraftChars: 8_192, replayTtlMs: 60_000, maxReplayEntries: 16,
        transport: new RecordingTransport({ status: 'applied', actualActiveSessionId: SESSION_ID }) })
      openServers.push(server)
      const cancellation = new AbortController()
      let attempts = 0
      const listening = listenWithRetry(server, { delaysMs: [60_000], signal: cancellation.signal,
        onFailure: () => { attempts += 1; cancellation.abort() } })
      await expect(listening).rejects.toThrow(/cancelled/u)
      expect(attempts).toBe(1)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
})
