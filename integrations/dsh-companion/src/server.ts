import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HostToClientTransport } from './transport.js'
import { AUTH_HEADER_SCHEME, ChallengeAuthenticator, RESPONSE_PROOF_HEADER, type AuthenticatedExchange } from './auth.js'
import { IdempotencyStore } from './idempotency.js'
import {
  COMMAND_PATH,
  HEALTH_PATH,
  SESSIONS_PATH,
  APPLICATION_ID,
  PROTOCOL_VERSION,
  BASELINE_RUNTIME,
  commandFingerprint,
  parseCompanionCommand,
  APPROVALS_PATH, APPROVAL_RESPONSE_PATH, parseApprovalResponse, validApprovalSessionId,
  AUTH_CHALLENGE_PATH, COMPANION_VERSION, APPROVALS_DISABLED_CODE,
  type ApprovalRpcResult,
  type AuthChallengeResponse,
  QUESTIONS_PATH, QUESTION_RESPONSE_PATH, parseQuestionResponse,
  type QuestionRpcResult,
  MARK_READ_PATH, parseMarkReadCommand, type MarkReadRpcResult,
  type CompanionCommand,
  type CompanionResponse,
  type CompanionHealthResponse,
  type CompanionSessionsResponse,
  type ProtocolErrorResponse,
} from './protocol.js'

export interface CompanionServerOptions {
  host?: '127.0.0.1'
  port: number
  token: string
  maxRequestBytes: number
  maxDraftChars: number
  replayTtlMs: number
  maxReplayEntries: number
  transport: HostToClientTransport
  runtimeVersion?: string | null
  /** Answer the approval endpoints. Off unless true. */
  approvals?: boolean
}

export interface CompanionServerAddress {
  host: '127.0.0.1'
  port: number
}

export interface CompanionServer {
  listen(): Promise<CompanionServerAddress>
  close(): Promise<void>
}

export interface ListenFailure {
  /** 1 for the first failed bind. */
  readonly attempt: number
  /** Node error code such as EADDRINUSE; never a message that could carry a path or secret. */
  readonly code: string
  readonly retryInMs: number
}

export interface ListenRetryOptions {
  readonly signal?: AbortSignal
  /** Delay before each retry; the last value repeats. */
  readonly delaysMs?: readonly number[]
  readonly onFailure?: (failure: ListenFailure) => void
}

export const DEFAULT_LISTEN_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]

export function listenErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : 'UNKNOWN'
}

/**
 * Keep trying to bind until it works or the signal aborts. Another program
 * holding the port is reported on every attempt through onFailure; the Bridge
 * meanwhile refuses that program because it cannot prove the token.
 */
export async function listenWithRetry(server: CompanionServer, options: ListenRetryOptions = {}): Promise<CompanionServerAddress> {
  const delays = options.delaysMs?.length ? options.delaysMs : DEFAULT_LISTEN_RETRY_DELAYS_MS
  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) throw new Error('companion listener was cancelled')
    try {
      return await server.listen()
    } catch (error) {
      const retryInMs = delays[Math.min(attempt, delays.length) - 1]!
      options.onFailure?.({ attempt, code: listenErrorCode(error), retryInMs })
      // An abort that already happened never fires its event.
      if (options.signal?.aborted) continue
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, retryInMs)
        options.signal?.addEventListener('abort', done, { once: true })
      })
    }
  }
}

class RequestTooLargeError extends Error {}

/** A connection must send its first byte within this time. */
const FIRST_BYTE_TIMEOUT_MS = 2_000

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function isLoopbackAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Signs the response of a request whose challenge proof was accepted. */
type ResponseSigner = (statusCode: number, payload: Buffer) => string
const responseSigners = new WeakMap<ServerResponse, ResponseSigner>()
const EMPTY_BODY = Buffer.alloc(0)

function writeJson(
  response: ServerResponse,
  statusCode: number,
  body: CompanionResponse | CompanionHealthResponse | CompanionSessionsResponse | ProtocolErrorResponse |
    ApprovalRpcResult | AuthChallengeResponse | QuestionRpcResult | MarkReadRpcResult,
): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const sign = responseSigners.get(response)
  response.writeHead(statusCode, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.byteLength,
    'x-content-type-options': 'nosniff',
    ...(sign === undefined ? {} : { [RESPONSE_PROOF_HEADER]: sign(statusCode, payload) }),
  })
  response.end(payload)
}

function writeProtocolError(response: ServerResponse, statusCode: number, code: string, message: string): void {
  writeJson(response, statusCode, {
    protocolVersion: PROTOCOL_VERSION,
    error: { code, message },
  })
}

async function readBoundedBody(request: IncomingMessage, maximumBytes: number): Promise<Buffer> {
  const declared = request.headers['content-length']
  if (declared !== undefined) {
    const parsed = Number(declared)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('invalid content-length')
    if (parsed > maximumBytes) throw new RequestTooLargeError('request body is too large')
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.length
    if (total > maximumBytes) throw new RequestTooLargeError('request body is too large')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks, total)
}

function responseFor(
  command: CompanionCommand,
  status: CompanionResponse['status'],
  activeSessionId: string | null,
  error?: CompanionResponse['error'],
): CompanionResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    commandId: command.commandId,
    requested: {
      sessionId: command.sessionId,
      operation: command.operation,
    },
    actual: { activeSessionId },
    status,
    replayed: false,
    ...(error === undefined ? {} : { error }),
  }
}

function statusCodeFor(response: CompanionResponse): number {
  if (response.status === 'ok') return 200
  if (response.status === 'unavailable') return 503
  return response.error?.code === 'SESSION_MISMATCH' || response.error?.code === 'COMMAND_ID_CONFLICT'
    ? 409
    : 422
}

async function executeCommand(transport: HostToClientTransport, command: CompanionCommand, signal?: AbortSignal): Promise<CompanionResponse> {
  if (transport.exactSessionGuard !== true) {
    return responseFor(command, 'unavailable', null, {
      code: 'UNSAFE_ADAPTER',
      message: 'host-to-client transport does not declare an exact-session guard',
    })
  }

  try {
    const result = await transport.executeExact(command, signal)
    if (result.status === 'applied' && result.actualActiveSessionId !== command.sessionId) {
      return responseFor(command, 'unavailable', result.actualActiveSessionId, {
        code: 'ADAPTER_CONTRACT_VIOLATION',
        message: 'client executor reported success for a different active session',
      })
    }

    if (result.status === 'applied') return responseFor(command, 'ok', result.actualActiveSessionId)

    return responseFor(
      command,
      result.status === 'unavailable' ? 'unavailable' : 'rejected',
      result.actualActiveSessionId,
      {
        code: result.code ?? (result.status === 'unavailable' ? 'ADAPTER_UNAVAILABLE' : 'OPERATION_REJECTED'),
        message: result.message ?? 'operation was not applied',
      },
    )
  } catch {
    return responseFor(command, 'unavailable', null, {
      code: 'ADAPTER_FAILURE',
      message: 'host-to-client transport failed without a confirmed operation',
    })
  }
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error))
    server.closeAllConnections()
  })
}

export function createCompanionServer(options: CompanionServerOptions): CompanionServer {
  const host = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1') throw new Error('companion server must bind to 127.0.0.1')
  if (options.transport.exactSessionGuard !== true) throw new Error('transport must enforce exact session identity')
  // Validates the token; from here on it exists only as an HMAC key.
  const authenticator = new ChallengeAuthenticator(options.token)
  let failedListenAttempts = 0
  let lastListenErrorCode: string | null = null
  const startedAt = new Date().toISOString()
  const replays = new IdempotencyStore<CompanionResponse>(options.maxReplayEntries, options.replayTtlMs)

  // Checked every second instead of Node's default 30, so a request whose
  // header is not complete after headersTimeout is closed promptly.
  const server = createServer({ connectionsCheckingInterval: 1_000 }, async (request, response) => {
    try {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        writeProtocolError(response, 403, 'LOOPBACK_REQUIRED', 'requests are accepted only from loopback')
        return
      }
      if (request.url === AUTH_CHALLENGE_PATH) {
        // Unauthenticated by design: it hands out a nonce and proves this server
        // knows the token. It discloses nothing else and changes no state.
        if (request.method !== 'POST') { response.setHeader('allow', 'POST'); writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use POST'); return }
        if (request.headers.origin !== undefined) {
          writeProtocolError(response, 403, 'ORIGIN_NOT_ALLOWED', 'the challenge endpoint is for the local broker')
          return
        }
        let hello: unknown
        try { hello = JSON.parse(UTF8_DECODER.decode(await readBoundedBody(request, 512))) }
        catch (error) { writeProtocolError(response, error instanceof RequestTooLargeError ? 413 : 400, 'INVALID_CHALLENGE_REQUEST', 'invalid bounded JSON request'); return }
        const record = hello !== null && typeof hello === 'object' && !Array.isArray(hello) ? hello as Record<string, unknown> : null
        const issued = record !== null && record.protocolVersion === PROTOCOL_VERSION &&
          Object.keys(record).every((key) => key === 'protocolVersion' || key === 'clientNonce')
          ? authenticator.issue(record.clientNonce, Date.now(), request.socket) : null
        if (issued === null) { writeProtocolError(response, 400, 'INVALID_CHALLENGE_REQUEST', 'protocolVersion and a 32-byte base64url clientNonce are required'); return }
        writeJson(response, 200, { protocolVersion: PROTOCOL_VERSION, companionVersion: COMPANION_VERSION, ...issued })
        return
      }
      const approvalUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
      const isApproval = approvalUrl.pathname === APPROVALS_PATH || approvalUrl.pathname === APPROVAL_RESPONSE_PATH
      const isQuestion = approvalUrl.pathname === QUESTIONS_PATH || approvalUrl.pathname === QUESTION_RESPONSE_PATH
      const isMarkRead = approvalUrl.pathname === MARK_READ_PATH
      if (request.url !== COMMAND_PATH && request.url !== HEALTH_PATH && request.url !== SESSIONS_PATH && !isApproval &&
          !isQuestion && !isMarkRead) {
        writeProtocolError(response, 404, 'NOT_FOUND', 'endpoint not found')
        return
      }
      response.setHeader('www-authenticate', AUTH_HEADER_SCHEME)
      if (request.headers.authorization?.startsWith('Bearer ')) {
        writeProtocolError(response, 401, 'AUTH_SCHEME_UNSUPPORTED',
          'bearer tokens are not accepted since companion 0.1.8; upgrade the Bridge to challenge-response authentication')
        return
      }
      // The proof covers the body, so the bounded body is read before the check.
      let requestBody: Buffer = EMPTY_BODY
      if (request.method === 'POST') {
        try {
          requestBody = await readBoundedBody(request, options.maxRequestBytes)
        } catch (error) {
          if (error instanceof RequestTooLargeError) writeProtocolError(response, 413, 'REQUEST_TOO_LARGE', error.message)
          else writeProtocolError(response, 400, 'INVALID_REQUEST', 'request body could not be read')
          return
        }
      }
      const exchange: AuthenticatedExchange | null = authenticator.verify(
        request.headers.authorization, request.method ?? '', request.url ?? '', requestBody)
      if (exchange === null) {
        writeProtocolError(response, 401, 'UNAUTHORIZED', 'missing, expired, reused or invalid challenge proof')
        return
      }
      response.removeHeader('www-authenticate')
      responseSigners.set(response, (statusCode, payload) => authenticator.signResponse(exchange, statusCode, payload))
      if (isApproval) {
        // Broker HTTP requests are not browser cross-origin requests. Renderer
        // access remains exclusively on the origin/token-checked WebSocket.
        if (request.headers.origin !== undefined) {
          writeProtocolError(response, 403, 'ORIGIN_NOT_ALLOWED', 'approval HTTP endpoints are for the authenticated local broker')
          return
        }
        if (options.approvals !== true) {
          // A signed refusal, so the Bridge can tell a deliberate setting from a
          // failure. Nothing is asked of the renderer.
          writeProtocolError(response, 403, APPROVALS_DISABLED_CODE,
            'approvals through the companion are turned off in the plugin configuration (approvals: false); answer them in DeepSeek Harness Desktop')
          return
        }
        const cancellation = new AbortController()
        request.once('aborted', () => cancellation.abort())
        response.once('close', () => { if (!response.writableEnded) cancellation.abort() })
        let result: ApprovalRpcResult
        if (approvalUrl.pathname === APPROVALS_PATH) {
          if (request.method !== 'GET') { response.setHeader('allow', 'GET'); writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use GET'); return }
          const params = [...approvalUrl.searchParams]
          const sessionId = approvalUrl.searchParams.get('sessionId')
          if (params.length !== 1 || params[0]?.[0] !== 'sessionId' || !validApprovalSessionId(sessionId)) {
            writeProtocolError(response, 400, 'INVALID_SESSION_ID', 'exact sessionId is required'); return
          }
          if (!options.transport.pendingApprovals) { writeProtocolError(response, 503, 'APPROVAL_ADAPTER_UNAVAILABLE', 'renderer approval API is unavailable'); return }
          result = await options.transport.pendingApprovals(sessionId, cancellation.signal)
        } else {
          if (request.method !== 'POST') { response.setHeader('allow', 'POST'); writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use POST'); return }
          if (approvalUrl.search || request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
            writeProtocolError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'use application/json without query parameters'); return
          }
          let decoded: unknown
          try { decoded = JSON.parse(UTF8_DECODER.decode(requestBody)) }
          catch { writeProtocolError(response, 400, 'INVALID_APPROVAL_REQUEST', 'invalid bounded JSON request'); return }
          const command = parseApprovalResponse(decoded)
          if (!command) { writeProtocolError(response, 400, 'INVALID_APPROVAL_REQUEST', 'explicit decision and complete unexpired observation are required'); return }
          if (!options.transport.respondApproval) { writeProtocolError(response, 503, 'APPROVAL_ADAPTER_UNAVAILABLE', 'renderer approval API is unavailable'); return }
          // No replay that might invoke another SDK response. The renderer owns
          // the irreversible per-prompt lock, including lost acknowledgements.
          result = await options.transport.respondApproval(command, cancellation.signal)
        }
        writeJson(response, result.status === 'ok' ? 200 : result.status === 'unavailable' ? 503 : 409, result)
        return
      }
      if (isQuestion) {
        // Same broker-only rule as approvals: no browser origin on these endpoints.
        if (request.headers.origin !== undefined) {
          writeProtocolError(response, 403, 'ORIGIN_NOT_ALLOWED', 'question HTTP endpoints are for the authenticated local broker')
          return
        }
        const cancellation = new AbortController()
        request.once('aborted', () => cancellation.abort())
        response.once('close', () => { if (!response.writableEnded) cancellation.abort() })
        let result: QuestionRpcResult
        if (approvalUrl.pathname === QUESTIONS_PATH) {
          if (request.method !== 'GET') { response.setHeader('allow', 'GET'); writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use GET'); return }
          const params = [...approvalUrl.searchParams]
          const sessionId = approvalUrl.searchParams.get('sessionId')
          if (params.length !== 1 || params[0]?.[0] !== 'sessionId' || !validApprovalSessionId(sessionId)) {
            writeProtocolError(response, 400, 'INVALID_SESSION_ID', 'exact sessionId is required'); return
          }
          if (!options.transport.pendingQuestions) { writeProtocolError(response, 503, 'QUESTION_ADAPTER_UNAVAILABLE', 'renderer question API is unavailable'); return }
          result = await options.transport.pendingQuestions(sessionId, cancellation.signal)
        } else {
          if (request.method !== 'POST') { response.setHeader('allow', 'POST'); writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use POST'); return }
          if (approvalUrl.search || request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
            writeProtocolError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'use application/json without query parameters'); return
          }
          // The observation is capped at 12 000 UTF-8 bytes and the response echoes
          // only its context plus labels it showed, so the default body limit fits.
          let decoded: unknown
          try { decoded = JSON.parse(UTF8_DECODER.decode(requestBody)) }
          catch { writeProtocolError(response, 400, 'INVALID_QUESTION_REQUEST', 'invalid bounded JSON request'); return }
          const command = parseQuestionResponse(decoded)
          if (!command) { writeProtocolError(response, 400, 'INVALID_QUESTION_REQUEST', 'explicit option answers and complete unexpired observation are required'); return }
          if (!options.transport.respondQuestion) { writeProtocolError(response, 503, 'QUESTION_ADAPTER_UNAVAILABLE', 'renderer question API is unavailable'); return }
          // No replay: the renderer owns the one-shot lock, including lost acknowledgements.
          result = await options.transport.respondQuestion(command, cancellation.signal)
        }
        writeJson(response, result.status === 'ok' ? 200 : result.status === 'unavailable' ? 503 : 409, result)
        return
      }
      if (isMarkRead) {
        // Same broker-only rule as approvals and questions.
        if (request.headers.origin !== undefined) {
          writeProtocolError(response, 403, 'ORIGIN_NOT_ALLOWED', 'mark-read is for the authenticated local broker')
          return
        }
        if (request.method !== 'POST') { response.setHeader('allow', 'POST'); writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use POST'); return }
        if (approvalUrl.search || request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
          writeProtocolError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'use application/json without query parameters'); return
        }
        let decoded: unknown
        try { decoded = JSON.parse(UTF8_DECODER.decode(requestBody)) }
        catch { writeProtocolError(response, 400, 'INVALID_MARK_READ_REQUEST', 'invalid bounded JSON request'); return }
        const command = parseMarkReadCommand(decoded)
        if (!command) { writeProtocolError(response, 400, 'INVALID_MARK_READ_REQUEST', 'protocolVersion, commandId and exact sessionId are required'); return }
        if (!options.transport.markRead) { writeProtocolError(response, 503, 'MARK_READ_ADAPTER_UNAVAILABLE', 'renderer mark-read is unavailable'); return }
        const cancellation = new AbortController()
        request.once('aborted', () => cancellation.abort())
        response.once('close', () => { if (!response.writableEnded) cancellation.abort() })
        // Idempotent by nature (a read mark cleared twice stays cleared): no replay store.
        const result = await options.transport.markRead(command, cancellation.signal)
        writeJson(response, result.status === 'ok' ? 200 : result.status === 'unsupported' ? 501
          : result.status === 'unavailable' ? 503 : 409, result)
        return
      }
      if (request.url === HEALTH_PATH) {
        if (request.method !== 'GET') {
          response.setHeader('allow', 'GET')
          writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use GET')
          return
        }
        const rendererConnected = options.transport.rendererConnected === true
        const snapshotStatus = options.transport.snapshotStatus ?? {
          fresh: Boolean(options.transport.sessionSnapshot),
          lastSnapshotAt: options.transport.sessionSnapshot?.sampledAt ?? null,
          snapshotAgeMs: null,
        }
        const ready = rendererConnected && snapshotStatus.fresh
        writeJson(response, ready ? 200 : 503, {
          protocolVersion: PROTOCOL_VERSION,
          status: ready ? 'ready' : 'degraded',
          rendererConnected,
          snapshotFresh: snapshotStatus.fresh,
          lastSnapshotAt: snapshotStatus.lastSnapshotAt,
          snapshotAgeMs: snapshotStatus.snapshotAgeMs,
          ...(snapshotStatus.errorStage ? { snapshotErrorStage: snapshotStatus.errorStage } : {}),
          startedAt,
          applicationId: APPLICATION_ID,
          runtimeVersion: options.runtimeVersion ?? null,
          baselineRuntime: BASELINE_RUNTIME,
          capabilities: options.transport.capabilities ?? null,
          companionVersion: COMPANION_VERSION,
          listener: { failedAttempts: failedListenAttempts, lastErrorCode: lastListenErrorCode },
          approvalsEnabled: options.approvals === true,
        } satisfies CompanionHealthResponse)
        return
      }
      if (request.url === SESSIONS_PATH) {
        if (request.method !== 'GET') {
          response.setHeader('allow', 'GET')
          writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use GET')
          return
        }
        const snapshot = options.transport.refreshSessionSnapshot
          ? await options.transport.refreshSessionSnapshot(2_000)
          : options.transport.sessionSnapshot
        if (!options.transport.rendererConnected || !snapshot?.ready) {
          writeProtocolError(response, 503, 'SNAPSHOT_UNAVAILABLE', 'official Desktop has no fresh ready session snapshot')
          return
        }
        writeJson(response, 200, { ...snapshot, protocolVersion: PROTOCOL_VERSION, applicationId: APPLICATION_ID })
        return
      }
      if (request.method !== 'POST') {
        response.setHeader('allow', 'POST')
        writeProtocolError(response, 405, 'METHOD_NOT_ALLOWED', 'use POST')
        return
      }
      const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        writeProtocolError(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json')
        return
      }

      let decoded: unknown
      try {
        decoded = JSON.parse(UTF8_DECODER.decode(requestBody))
      } catch {
        writeProtocolError(response, 400, 'INVALID_JSON', 'request body must be valid UTF-8 JSON')
        return
      }

      const parsed = parseCompanionCommand(decoded, {
        maxCommandIdChars: 128,
        maxSessionIdChars: 512,
        maxDraftChars: options.maxDraftChars,
      })
      if (!parsed.ok) {
        writeProtocolError(response, parsed.code === 'UNSUPPORTED_PROTOCOL' ? 426 : 400, parsed.code, parsed.message)
        return
      }

      const command = parsed.command
      const cancellation = new AbortController()
      request.once('aborted', () => cancellation.abort())
      response.once('close', () => { if (!response.writableEnded) cancellation.abort() })
      const replay = await replays.run(
        command.commandId,
        commandFingerprint(command),
        () => executeCommand(options.transport, command, cancellation.signal),
      )

      if (replay.kind === 'capacity') {
        const busy = responseFor(command, 'unavailable', null, {
          code: 'SERVER_BUSY',
          message: 'idempotency capacity is temporarily exhausted',
        })
        writeJson(response, 503, busy)
        return
      }

      if (replay.kind === 'conflict') {
        const conflict = responseFor(command, 'rejected', replay.previous.actual.activeSessionId, {
          code: 'COMMAND_ID_CONFLICT',
          message: 'commandId was already used with a different request',
        })
        writeJson(response, 409, conflict)
        return
      }

      const result = replay.kind === 'replay'
        ? { ...replay.value, replayed: true }
        : replay.value
      writeJson(response, statusCodeFor(result), result)
    } catch {
      if (!response.headersSent) {
        writeProtocolError(response, 500, 'INTERNAL_ERROR', 'request failed safely')
      } else {
        response.destroy()
      }
    }
  })

  server.requestTimeout = 5_000
  server.headersTimeout = 2_000
  server.keepAliveTimeout = 1_000
  server.maxHeadersCount = 32
  // Node's header timeout starts with the first byte of a request. A connection
  // that never sends one is closed here after the same two seconds.
  server.on('connection', (socket) => {
    const timer = setTimeout(() => { if (socket.bytesRead === 0) socket.destroy() }, FIRST_BYTE_TIMEOUT_MS)
    socket.once('close', () => clearTimeout(timer))
  })
  // Idle connections are reclaimed by the timeouts above, not by a small cap: a
  // low limit would let a few dozen idle sockets shut the Bridge and the renderer
  // out. This bound only keeps a runaway client from exhausting descriptors.
  server.maxConnections = 1_024
  const detachTransport = options.transport.attach?.(server) ?? (() => {})

  return {
    listen: () => new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening)
        failedListenAttempts += 1
        lastListenErrorCode = listenErrorCode(error)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        const address = server.address() as AddressInfo | null
        if (address === null || address.address !== host) {
          void closeServer(server)
          reject(new Error('companion server did not bind to the required loopback address'))
          return
        }
        resolve({ host, port: address.port })
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(options.port, host)
    }),
    close: async () => {
      detachTransport()
      options.transport.close?.()
      await closeServer(server)
    },
  }
}
