import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'

import type { CommandExecutionResult, ExactSessionExecutor } from './execution.js'
import { PROTOCOL_VERSION, type CompanionCommand, type CompanionSessionSnapshot,
  type CompanionSnapshotErrorStage, type ApprovalRpcResult, type ApprovalResponseCommand,
  parseApprovalResponse, validApprovalSessionId, APPROVALS_DISABLED_CODE, type QuestionRpcResult,
  type QuestionResponseCommand, parseQuestionObservation, parseQuestionResponse, validSessionWaiting,
  type MarkReadCommand, type MarkReadRpcResult, parseMarkReadCommand } from './protocol.js'
import { FrameOpener, FrameSealer, RendererPairing, type AcceptedPairing, type RendererChallenge } from './renderer-pairing.js'

export const RENDERER_SOCKET_PATH = '/v1/renderer'
/**
 * v3: no credential in the WebSocket handshake; the renderer pairs by HMAC
 * challenge-response and every later message is a sequenced, MAC'd frame.
 */
export const RENDERER_SUBPROTOCOL = 'vibecoding-v3'
const MAX_UNPAIRED_SOCKETS = 4
const REJECTION_LOG_INTERVAL_MS = 60_000
/** A socket that has not even said hello is dropped quickly; the whole pairing gets PAIRING_TIMEOUT_MS. */
const HELLO_TIMEOUT_MS = 1_000
const PAIRING_TIMEOUT_MS = 2_000
/** How long the Host waits for the renderer to answer an approval request. */
export const APPROVAL_RPC_TIMEOUT_MS = 2_000
/** After "ready", the renderer's first valid frame must arrive within this time. */
const FIRST_FRAME_TIMEOUT_MS = 2_000
/**
 * The Host sends a frame at least this often. The renderer hangs up when it has
 * seen no valid frame for three intervals, so a socket that something keeps
 * open after the Host is gone does not stay "paired".
 */
export const HEARTBEAT_INTERVAL_MS = 5_000

interface RendererConnection {
  readonly socket: WebSocket
  readonly rendererId: string
  readonly generation: number
  /** Send one message as an authenticated frame. Nothing else may be written to the socket. */
  send(message: unknown, callback?: (error?: Error) => void): void
}

interface PendingCommand {
  readonly connection: RendererConnection
  readonly resolve: (result: CommandExecutionResult) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly signal?: AbortSignal
  readonly abort?: () => void
}

interface PendingSnapshotRefresh {
  readonly connection: RendererConnection
  readonly requestId: string
  readonly promise: Promise<CompanionSessionSnapshot | null>
  readonly resolve: (snapshot: CompanionSessionSnapshot | null) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface PendingApprovalRpc {
  readonly connection: RendererConnection
  readonly sessionId: string
  readonly command: ApprovalResponseCommand | undefined
  readonly resolve: (result: ApprovalRpcResult) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly signal: AbortSignal | undefined
  readonly abort: (() => void) | undefined
}

interface PendingMarkReadRpc {
  readonly connection: RendererConnection
  readonly command: MarkReadCommand
  readonly resolve: (result: MarkReadRpcResult) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly signal: AbortSignal | undefined
  readonly abort: (() => void) | undefined
}

interface PendingQuestionRpc {
  readonly connection: RendererConnection
  readonly sessionId: string
  readonly command: QuestionResponseCommand | undefined
  readonly resolve: (result: QuestionRpcResult) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly signal: AbortSignal | undefined
  readonly abort: (() => void) | undefined
}

export interface HostToClientTransport extends ExactSessionExecutor {
  readonly rendererConnected?: boolean
  readonly sessionSnapshot?: CompanionSessionSnapshot | null
  readonly capabilities?: RendererCapabilities | null
  readonly snapshotStatus?: {
    readonly fresh: boolean
    readonly lastSnapshotAt: string | null
    readonly snapshotAgeMs: number | null
    readonly errorStage?: CompanionSnapshotErrorStage
  }
  refreshSessionSnapshot?(timeoutMs?: number): Promise<CompanionSessionSnapshot | null>
  pendingApprovals?(sessionId: string, signal?: AbortSignal): Promise<ApprovalRpcResult>
  respondApproval?(command: ApprovalResponseCommand, signal?: AbortSignal): Promise<ApprovalRpcResult>
  pendingQuestions?(sessionId: string, signal?: AbortSignal): Promise<QuestionRpcResult>
  respondQuestion?(command: QuestionResponseCommand, signal?: AbortSignal): Promise<QuestionRpcResult>
  markRead?(command: MarkReadCommand, signal?: AbortSignal): Promise<MarkReadRpcResult>
  attach?(server: Server): () => void
  close?(): void
}

export type RendererCapabilityState = 'ok' | 'missing' | 'unobserved'
export interface RendererCapabilities {
  readonly composer: RendererCapabilityState
  readonly approvals: RendererCapabilityState
  /** Absent when an older renderer build reported capabilities. */
  readonly questions?: RendererCapabilityState
  /** Absent when an older renderer build reported capabilities. */
  readonly markRead?: RendererCapabilityState
}

function capabilityState(value: unknown): value is RendererCapabilityState {
  return value === 'ok' || value === 'missing' || value === 'unobserved'
}

export interface RendererRelayOptions {
  /** Pairing keys; defaults to a fresh state with its own boot ticket. */
  readonly pairing?: RendererPairing
  readonly maxPendingCommands?: number
  /** Diagnostics sink. Messages never contain keys, proofs or session content. */
  readonly log?: (message: string) => void
  /** Relay approval observations and answers to the renderer. Off unless true. */
  readonly approvals?: boolean
}

function safeId(value: unknown, maximum = 160): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum &&
    /^[A-Za-z0-9._:-]+$/u.test(value)
}

function loopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Keeps other web origins out. A local program can send any Origin header, so
 * this is not what authenticates the renderer: the pairing handshake is.
 */
function officialDesktopOrigin(origin: string | undefined): boolean {
  return origin === 'dsh-app://app'
}

function offersRendererProtocol(header: string | string[] | undefined): boolean {
  return (Array.isArray(header) ? header.join(',') : header ?? '').split(',')
    .some((value) => value.trim() === RENDERER_SUBPROTOCOL)
}

function unavailable(code: string, message: string, actualActiveSessionId: string | null = null): CommandExecutionResult {
  return { status: 'unavailable', actualActiveSessionId, code, message }
}

export class RendererRelayTransport implements HostToClientTransport {
  readonly name = 'renderer-websocket-relay'
  readonly exactSessionGuard = true as const
  readonly #pairing: RendererPairing
  readonly #log: (message: string) => void
  readonly #approvalsEnabled: boolean
  readonly #unpaired = new Set<WebSocket>()
  #lastRejectionLogAt = 0
  #lastFrameRejectionLogAt = 0
  readonly #maxPendingCommands: number
  readonly #wss = new WebSocketServer({
    noServer: true,
    // A frame carries its message as a JSON string, which can double the size of quoted content.
    maxPayload: 128 * 1024,
    handleProtocols: (protocols) => protocols.has(RENDERER_SUBPROTOCOL) ? RENDERER_SUBPROTOCOL : false,
  })
  readonly #pending = new Map<string, PendingCommand>()
  #connection: RendererConnection | null = null
  #detach: (() => void) | null = null
  #snapshot: CompanionSessionSnapshot | null = null
  #snapshotRefresh: PendingSnapshotRefresh | null = null
  #snapshotRequestSequence = 0
  #snapshotErrorStage: CompanionSnapshotErrorStage | undefined
  #capabilities: RendererCapabilities | null = null
  readonly #approvalRpcs = new Map<string, PendingApprovalRpc>()
  #approvalSequence = 0
  readonly #questionRpcs = new Map<string, PendingQuestionRpc>()
  #questionSequence = 0
  readonly #markReadRpcs = new Map<string, PendingMarkReadRpc>()
  #markReadSequence = 0

  get sessionSnapshot(): CompanionSessionSnapshot | null {
    if (!this.rendererConnected || this.#snapshot === null ||
        Date.now() - Date.parse(this.#snapshot.sampledAt) > 15_000) return null
    return this.#snapshot
  }

  /** Display-only report from the renderer; commands are refused at execution time. */
  get capabilities(): RendererCapabilities | null {
    return this.rendererConnected ? this.#capabilities : null
  }

  get rendererConnected(): boolean {
    return this.#connection?.socket.readyState === WebSocket.OPEN
  }

  get snapshotStatus(): NonNullable<HostToClientTransport['snapshotStatus']> {
    const sampledAt = this.#snapshot === null ? NaN : Date.parse(this.#snapshot.sampledAt)
    const age = Number.isFinite(sampledAt) ? Math.max(0, Date.now() - sampledAt) : null
    return {
      fresh: this.rendererConnected && this.#snapshot !== null && age !== null && age <= 15_000,
      lastSnapshotAt: this.#snapshot?.sampledAt ?? null,
      snapshotAgeMs: age,
      ...(this.#snapshotErrorStage ? { errorStage: this.#snapshotErrorStage } : {}),
    }
  }

  /** Exposed so the Host can inject the boot ticket; never serialized. */
  get pairing(): RendererPairing {
    return this.#pairing
  }

  constructor(options: RendererRelayOptions = {}) {
    this.#pairing = options.pairing ?? new RendererPairing()
    this.#log = options.log ?? ((message) => console.warn(message))
    this.#approvalsEnabled = options.approvals === true
    this.#maxPendingCommands = options.maxPendingCommands ?? 8
    if (!Number.isSafeInteger(this.#maxPendingCommands) || this.#maxPendingCommands < 1 || this.#maxPendingCommands > 64) {
      throw new Error('maxPendingCommands must be between 1 and 64')
    }
    this.#wss.on('connection', (socket) => this.#accept(socket))
  }

  attach(server: Server): () => void {
    if (this.#detach !== null) throw new Error('renderer relay is already attached')
    const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (request.url !== RENDERER_SOCKET_PATH || !loopback(request.socket.remoteAddress) ||
          !officialDesktopOrigin(request.headers.origin) ||
          !offersRendererProtocol(request.headers['sec-websocket-protocol'])) {
        socket.destroy()
        return
      }
      while (this.#unpaired.size >= MAX_UNPAIRED_SOCKETS) {
        // Oldest first: sockets that never pair cannot hold every slot against the real renderer.
        const oldest = this.#unpaired.values().next().value!
        this.#unpaired.delete(oldest)
        oldest.terminate()
      }
      this.#wss.handleUpgrade(request, socket, head, (webSocket) => this.#wss.emit('connection', webSocket, request))
    }
    server.on('upgrade', onUpgrade)
    this.#detach = () => server.off('upgrade', onUpgrade)
    return () => {
      this.#detach?.()
      this.#detach = null
    }
  }

  executeExact(command: CompanionCommand, signal?: AbortSignal): Promise<CommandExecutionResult> {
    const connection = this.#connection
    if (connection === null || connection.socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(unavailable('RENDERER_UNAVAILABLE', 'DSH renderer companion is not connected'))
    }
    if (signal?.aborted) return Promise.resolve(unavailable('COMMAND_CANCELLED', 'Bridge request was cancelled'))
    if (this.#pending.size >= this.#maxPendingCommands) {
      return Promise.resolve(unavailable('RENDERER_BUSY', 'DSH renderer command queue is full'))
    }
    const expiresAt = Date.parse(command.expiresAt)
    const remaining = expiresAt - Date.now()
    if (!Number.isFinite(expiresAt) || remaining <= 0) {
      return Promise.resolve(unavailable('COMMAND_EXPIRED', 'DSH command expired before renderer delivery'))
    }

    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.#settle(command.commandId, unavailable('COMMAND_EXPIRED', 'DSH command expired before completion')),
        remaining,
      )
      const abort = signal === undefined ? undefined : () => {
        if (connection.socket.readyState === WebSocket.OPEN) {
          connection.send({ type: 'cancel', protocolVersion: PROTOCOL_VERSION, commandId: command.commandId })
        }
        this.#settle(command.commandId, unavailable('COMMAND_CANCELLED', 'Bridge request was cancelled'))
      }
      this.#pending.set(command.commandId, {
        connection,
        resolve,
        timer,
        ...(signal === undefined ? {} : { signal }),
        ...(abort === undefined ? {} : { abort }),
      })
      if (abort) signal!.addEventListener('abort', abort, { once: true })
      connection.send({ type: 'command', protocolVersion: PROTOCOL_VERSION, command }, (error) => {
        if (error) this.#settle(command.commandId, unavailable('RENDERER_SEND_FAILED', 'DSH renderer command could not be sent'))
      })
    })
  }

  refreshSessionSnapshot(timeoutMs = 2_000): Promise<CompanionSessionSnapshot | null> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 5_000) {
      return Promise.resolve(null)
    }
    const cached = this.sessionSnapshot
    if (cached !== null && Date.now() - Date.parse(cached.sampledAt) <= 1_000) {
      return Promise.resolve(cached)
    }
    const connection = this.#connection
    if (connection === null || connection.socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null)
    }
    if (this.#snapshotRefresh?.connection === connection) return this.#snapshotRefresh.promise

    this.#snapshotRequestSequence += 1
    const requestId = `snapshot-${connection.generation}-${this.#snapshotRequestSequence}`
    let resolveRefresh!: (snapshot: CompanionSessionSnapshot | null) => void
    const promise = new Promise<CompanionSessionSnapshot | null>((resolve) => { resolveRefresh = resolve })
    const timer = setTimeout(() => {
      const pending = this.#snapshotRefresh
      if (pending?.connection !== connection || pending.requestId !== requestId) return
      this.#settleSnapshotRefresh(null)
      // An OPEN socket that no longer answers application-level snapshot
      // requests is not healthy. Recycle it so the renderer client reconnects
      // and publishes a fresh catalog instead of remaining falsely connected.
      if (this.#connection === connection && connection.socket.readyState === WebSocket.OPEN) {
        connection.socket.close(4008, 'snapshot timeout')
      }
    }, timeoutMs)
    this.#snapshotRefresh = { connection, requestId, promise, resolve: resolveRefresh, timer }
    connection.send({
      type: 'snapshot.request', protocolVersion: PROTOCOL_VERSION,
      rendererId: connection.rendererId, requestId,
    }, (error) => { if (error) this.#settleSnapshotRefresh(null) })
    return promise
  }

  close(): void {
    this.#replaceConnection(null, 'RENDERER_DISCONNECTED', 'DSH renderer companion disconnected')
    for (const socket of this.#unpaired) socket.terminate()
    this.#unpaired.clear()
    this.#wss.close()
  }

  #reportRejectedPairing(reason: string): void {
    const now = Date.now()
    if (now - this.#lastRejectionLogAt < REJECTION_LOG_INTERVAL_MS) return
    this.#lastRejectionLogAt = now
    this.#log(`dsh-companion: rejected a renderer pairing attempt (${reason}). ` +
      'If the Desktop window was reloaded, quit and reopen DeepSeek Harness Desktop to pair again.')
  }

  /** Limited separately, so that refused pairing attempts cannot hide it. */
  #reportRejectedFrame(): void {
    const now = Date.now()
    if (now - this.#lastFrameRejectionLogAt < REJECTION_LOG_INTERVAL_MS) return
    this.#lastFrameRejectionLogAt = now
    this.#log('dsh-companion: dropped the renderer connection: a message failed authentication after pairing ' +
      '(not a valid, in-order frame). Something between the Desktop window and this Host changed or added a message, ' +
      'or the client bundle is from another build.')
  }

  pendingApprovals(sessionId: string, signal?: AbortSignal): Promise<ApprovalRpcResult> {
    return this.#approvalRpc(sessionId, undefined, signal)
  }

  respondApproval(command: ApprovalResponseCommand, signal?: AbortSignal): Promise<ApprovalRpcResult> {
    return this.#approvalRpc(command.sessionId, command, signal)
  }

  pendingQuestions(sessionId: string, signal?: AbortSignal): Promise<QuestionRpcResult> {
    return this.#questionRpc(sessionId, undefined, signal)
  }

  respondQuestion(command: QuestionResponseCommand, signal?: AbortSignal): Promise<QuestionRpcResult> {
    return this.#questionRpc(command.sessionId, command, signal)
  }

  markRead(command: MarkReadCommand, signal?: AbortSignal): Promise<MarkReadRpcResult> {
    const connection = this.#connection
    const failure = (code: string, status: MarkReadRpcResult['status'] = 'unavailable'): MarkReadRpcResult =>
      ({ protocolVersion: PROTOCOL_VERSION, sessionId: command.sessionId, status, error: { code, message: code } })
    if (!parseMarkReadCommand(command)) return Promise.resolve(failure('INVALID_MARK_READ_REQUEST', 'rejected'))
    if (!connection || !this.rendererConnected || signal?.aborted) return Promise.resolve(failure('RENDERER_UNAVAILABLE'))
    if (this.#markReadRpcs.size >= this.#maxPendingCommands) return Promise.resolve(failure('RENDERER_BUSY'))
    const requestId = `read-${connection.generation}-${++this.#markReadSequence}`
    return new Promise(resolve => {
      const settle = (result: MarkReadRpcResult) => this.#settleMarkRead(requestId, result)
      const timer = setTimeout(() => settle(failure('MARK_READ_ACK_TIMEOUT')), 2_000)
      const abort = signal ? () => settle(failure('MARK_READ_CANCELLED')) : undefined
      this.#markReadRpcs.set(requestId, { connection, command, resolve, timer, signal, abort })
      if (abort) signal!.addEventListener('abort', abort, { once: true })
      connection.send({ type: 'read.request', protocolVersion: PROTOCOL_VERSION,
        rendererId: connection.rendererId, generation: connection.generation, requestId,
        sessionId: command.sessionId, commandId: command.commandId }, error => {
        if (error) settle(failure('RENDERER_SEND_FAILED'))
      })
    })
  }

  #settleMarkRead(requestId: string, result: MarkReadRpcResult): void {
    const pending = this.#markReadRpcs.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.abort) pending.signal?.removeEventListener('abort', pending.abort)
    this.#markReadRpcs.delete(requestId)
    pending.resolve(result)
  }

  #parseMarkReadResult(value: unknown, pending: PendingMarkReadRpc): MarkReadRpcResult | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const result = value as MarkReadRpcResult
    if (result.protocolVersion !== PROTOCOL_VERSION || result.sessionId !== pending.command.sessionId ||
        !['ok', 'unsupported', 'rejected', 'unavailable'].includes(result.status)) return null
    const base = { protocolVersion: PROTOCOL_VERSION, sessionId: pending.command.sessionId } as const
    if (result.status === 'ok') {
      return result.commandId === pending.command.commandId && typeof result.cleared === 'boolean'
        ? { ...base, status: 'ok', commandId: result.commandId, cleared: result.cleared } : null
    }
    if (!result.error || !safeId(result.error.code, 128) || typeof result.error.message !== 'string' ||
        result.error.message.length > 512) return null
    return { ...base, status: result.status, error: { code: result.error.code, message: result.error.message } }
  }

  #questionFailure(sessionId: string, code: string): QuestionRpcResult {
    return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'unavailable', error: { code, message: code } }
  }

  #questionRpc(sessionId: string, command: QuestionResponseCommand | undefined, signal?: AbortSignal): Promise<QuestionRpcResult> {
    const connection = this.#connection
    if (!validApprovalSessionId(sessionId) || !connection || !this.rendererConnected || signal?.aborted) {
      return Promise.resolve(this.#questionFailure(sessionId, 'RENDERER_UNAVAILABLE'))
    }
    if (command && (!parseQuestionResponse(command) || command.rendererId !== connection.rendererId ||
        command.generation !== connection.generation)) return Promise.resolve(this.#questionFailure(sessionId, 'QUESTION_GENERATION_MISMATCH'))
    if (this.#questionRpcs.size >= this.#maxPendingCommands) return Promise.resolve(this.#questionFailure(sessionId, 'RENDERER_BUSY'))
    const requestId = `question-${connection.generation}-${++this.#questionSequence}`
    return new Promise(resolve => {
      const timeout = Math.max(1, command ? Math.min(2_000, Date.parse(command.expiresAt) - Date.now()) : 2_000)
      // As for approvals: the moment this Host stops waiting, so an answer held
      // back on the way is not given after the Bridge was told it failed.
      const deadlineAt = Date.now() + timeout
      const cancel = (code: string) => {
        if (connection.socket.readyState === WebSocket.OPEN) {
          connection.send({ type: 'question.cancel', protocolVersion: PROTOCOL_VERSION,
            rendererId: connection.rendererId, requestId })
        }
        this.#settleQuestion(requestId, this.#questionFailure(sessionId, code))
      }
      const timer = setTimeout(() => cancel('QUESTION_ACK_TIMEOUT'), timeout)
      const abort = signal ? () => cancel('QUESTION_CANCELLED') : undefined
      this.#questionRpcs.set(requestId, { connection, sessionId, command, resolve, timer, signal, abort })
      if (abort) signal!.addEventListener('abort', abort, { once: true })
      connection.send({ type: 'question.request', protocolVersion: PROTOCOL_VERSION,
        rendererId: connection.rendererId, generation: connection.generation, requestId, sessionId, deadlineAt,
        operation: command ? 'respond' : 'pending', ...(command ? { command } : {}) }, error => {
          if (error) this.#settleQuestion(requestId, this.#questionFailure(sessionId, 'RENDERER_SEND_FAILED'))
        })
    })
  }

  #settleQuestion(requestId: string, result: QuestionRpcResult): void {
    const pending = this.#questionRpcs.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.abort) pending.signal?.removeEventListener('abort', pending.abort)
    this.#questionRpcs.delete(requestId)
    pending.resolve(result)
  }

  #parseQuestionResult(value: unknown, pending: PendingQuestionRpc): QuestionRpcResult | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const result = value as QuestionRpcResult
    if (result.protocolVersion !== PROTOCOL_VERSION || result.sessionId !== pending.sessionId ||
        !['ok', 'rejected', 'unavailable'].includes(result.status)) return null
    if (result.error && (!safeId(result.error.code, 128) || typeof result.error.message !== 'string' || result.error.message.length > 512)) return null
    if (result.status !== 'ok') return result.error ? { protocolVersion: PROTOCOL_VERSION,
      sessionId: pending.sessionId, status: result.status, error: { code: result.error.code, message: result.error.message } } : null
    if (pending.command) return result.commandId === pending.command.commandId && result.questions === undefined ?
      { protocolVersion: PROTOCOL_VERSION, sessionId: pending.sessionId, status: 'ok', commandId: result.commandId } : null
    if (!Array.isArray(result.questions) || result.questions.length > 1 || result.commandId !== undefined) return null
    if (result.questions.length === 0) return { protocolVersion: PROTOCOL_VERSION, sessionId: pending.sessionId, status: 'ok', questions: [] }
    const row = parseQuestionObservation(result.questions[0])
    if (!row || row.sessionId !== pending.sessionId || row.rendererId !== pending.connection.rendererId ||
        row.generation !== pending.connection.generation) return null
    return { protocolVersion: PROTOCOL_VERSION, sessionId: pending.sessionId, status: 'ok', questions: [row] }
  }

  #approvalFailure(sessionId: string, code: string): ApprovalRpcResult {
    return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'unavailable', error: { code, message: code } }
  }

  #approvalRpc(sessionId: string, command: ApprovalResponseCommand | undefined, signal?: AbortSignal): Promise<ApprovalRpcResult> {
    // The server refuses first; this keeps any other caller from reaching the renderer.
    if (!this.#approvalsEnabled) return Promise.resolve(this.#approvalFailure(sessionId, APPROVALS_DISABLED_CODE))
    const connection = this.#connection
    if (!validApprovalSessionId(sessionId) || !connection || !this.rendererConnected || signal?.aborted) {
      return Promise.resolve(this.#approvalFailure(sessionId, 'RENDERER_UNAVAILABLE'))
    }
    if (command && (!parseApprovalResponse(command) || command.rendererId !== connection.rendererId ||
        command.generation !== connection.generation)) return Promise.resolve(this.#approvalFailure(sessionId, 'APPROVAL_GENERATION_MISMATCH'))
    if (this.#approvalRpcs.size >= this.#maxPendingCommands) return Promise.resolve(this.#approvalFailure(sessionId, 'RENDERER_BUSY'))
    const requestId = `approval-${connection.generation}-${++this.#approvalSequence}`
    return new Promise(resolve => {
      const timeout = Math.max(1, command
        ? Math.min(APPROVAL_RPC_TIMEOUT_MS, Date.parse(command.expiresAt) - Date.now()) : APPROVAL_RPC_TIMEOUT_MS)
      // The moment this Host stops waiting, as wall-clock time. A frame proves
      // who sent a request and in which order, not when: without this, a request
      // held back on the way would still be carried out after the Bridge was
      // told it failed. Host and renderer run on one machine and share the clock.
      const deadlineAt = Date.now() + timeout
      const cancel = (code: string) => {
        if (connection.socket.readyState === WebSocket.OPEN) {
          connection.send({ type: 'approval.cancel', protocolVersion: PROTOCOL_VERSION,
            rendererId: connection.rendererId, requestId })
        }
        this.#settleApproval(requestId, this.#approvalFailure(sessionId, code))
      }
      const timer = setTimeout(() => cancel('APPROVAL_ACK_TIMEOUT'), timeout)
      const abort = signal ? () => cancel('APPROVAL_CANCELLED') : undefined
      this.#approvalRpcs.set(requestId, { connection, sessionId, command, resolve, timer, signal, abort })
      if (abort) signal!.addEventListener('abort', abort, { once: true })
      connection.send({ type: 'approval.request', protocolVersion: PROTOCOL_VERSION,
        rendererId: connection.rendererId, generation: connection.generation, requestId, sessionId, deadlineAt,
        operation: command ? 'respond' : 'pending', ...(command ? { command } : {}) }, error => {
          if (error) this.#settleApproval(requestId, this.#approvalFailure(sessionId, 'RENDERER_SEND_FAILED'))
        })
    })
  }

  #settleApproval(requestId: string, result: ApprovalRpcResult): void {
    const pending = this.#approvalRpcs.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    if (pending.abort) pending.signal?.removeEventListener('abort', pending.abort)
    this.#approvalRpcs.delete(requestId)
    pending.resolve(result)
  }

  #parseApprovalResult(value: unknown, pending: PendingApprovalRpc): ApprovalRpcResult | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const result = value as ApprovalRpcResult
    if (result.protocolVersion !== PROTOCOL_VERSION || result.sessionId !== pending.sessionId ||
        !['ok', 'rejected', 'unavailable'].includes(result.status)) return null
    if (result.error && (!safeId(result.error.code, 128) || typeof result.error.message !== 'string' || result.error.message.length > 512)) return null
    if (result.status !== 'ok') return result.error ? { protocolVersion: PROTOCOL_VERSION,
      sessionId: pending.sessionId, status: result.status, error: { code: result.error.code, message: result.error.message } } : null
    if (pending.command) return result.commandId === pending.command.commandId && result.approvals === undefined ?
      { protocolVersion: PROTOCOL_VERSION, sessionId: pending.sessionId, status: 'ok', commandId: result.commandId } : null
    if (!Array.isArray(result.approvals) || result.approvals.length > 1 || result.commandId !== undefined) return null
    if (result.approvals.length === 0) return { protocolVersion: PROTOCOL_VERSION, sessionId: pending.sessionId, status: 'ok', approvals: [] }
    const row = result.approvals[0]!
    const parsed = parseApprovalResponse({ ...row, protocolVersion: PROTOCOL_VERSION, commandId: 'validate', decision: 'deny' })
    if (!parsed || row.sessionId !== pending.sessionId || row.rendererId !== pending.connection.rendererId ||
        row.generation !== pending.connection.generation) return null
    return { protocolVersion: PROTOCOL_VERSION, sessionId: pending.sessionId, status: 'ok', approvals: [{
      observationId: parsed.observationId, requestId: parsed.requestId, sessionId: parsed.sessionId,
      rendererId: parsed.rendererId, generation: parsed.generation, expiresAt: parsed.expiresAt, context: parsed.context }] }
  }

  #accept(socket: WebSocket): void {
    // 'confirming': the proof was accepted and "ready" was sent, but nothing
    // authenticated has come back yet, so the socket does not hold the seat.
    let stage: 'hello' | 'auth' | 'confirming' | 'paired' | 'dropped' = 'hello'
    let seat: AcceptedPairing | null = null
    let rendererId = ''
    let clientNonce = ''
    let challenge: RendererChallenge | null = null
    let rotation: { nextKey: string; clientNonce: string; serverNonce: string } | null = null
    let sealer: FrameSealer | null = null
    let opener: FrameOpener | null = null
    const sendFrame = (message: unknown, callback?: (error?: Error) => void) => {
      if (sealer === null || socket.readyState !== WebSocket.OPEN) {
        callback?.(new Error('renderer socket is not open'))
        return
      }
      socket.send(sealer.seal(message), callback)
    }
    this.#unpaired.add(socket)
    let pairingTimer: ReturnType<typeof setTimeout> | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    // The one way this side gives up on the socket, whatever the stage: from
    // then on nothing received on it is read, whether or not it would verify,
    // and it no longer counts as an unpaired socket in waiting.
    const drop = (code: number, reason: string) => {
      stage = 'dropped'
      clearTimeout(pairingTimer)
      clearInterval(heartbeat)
      this.#unpaired.delete(socket)
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason)
    }
    pairingTimer = setTimeout(() => drop(4000, 'pairing timeout'), HELLO_TIMEOUT_MS)
    socket.on('message', (data) => {
      if (stage === 'dropped') return
      const text = this.#messageText(data)
      if (text === null) {
        drop(4002, 'invalid message')
        return
      }
      if (stage === 'confirming' || stage === 'paired') {
        // From here on only frames count. One that does not verify, or is out
        // of order, ends the connection: nothing a relay adds or changes is used.
        const framed = opener!.open(text)
        if (framed === null) {
          this.#reportRejectedFrame()
          // Closing makes the socket not OPEN at once, so the relay stops treating
          // it as the connected renderer before the close handshake completes.
          drop(4004, 'frame rejected')
          return
        }
        if (stage === 'confirming') {
          // The first valid frame shows that "ready" reached a holder of the
          // session keys. Only now does this socket become the renderer.
          if (seat!.viaTicket && this.rendererConnected) {
            this.#reportRejectedPairing('the boot ticket was presented while a renderer is paired')
            drop(4003, 'renderer already paired')
            return
          }
          clearTimeout(pairingTimer)
          this.#unpaired.delete(socket)
          stage = 'paired'
          this.pairing.seat(seat!)
          const replaced = this.rendererConnected
          this.#replaceConnection(
            { socket, rendererId, generation: seat!.generation, send: sendFrame },
            'RENDERER_REPLACED',
            'DSH renderer companion was replaced',
          )
          if (seat!.ticketReused) {
            this.#log('dsh-companion: the boot ticket was accepted again because no paired renderer was connected ' +
              `(generation ${seat!.generation}); expected after a Desktop window reload`)
          }
          if (replaced) {
            this.#log(`dsh-companion: a newly paired renderer replaced the connected one (generation ${seat!.generation})`)
          }
          // An authenticated sign of life. It carries nothing; its MAC and
          // sequence number are what the renderer checks.
          heartbeat = setInterval(() => sendFrame({ type: 'ping', protocolVersion: PROTOCOL_VERSION, rendererId }), HEARTBEAT_INTERVAL_MS)
          heartbeat.unref()
        }
        this.#handlePairedMessage(socket, framed, rendererId, sendFrame, rotation, () => { rotation = null })
        return
      }
      const parsed = this.#parseJsonObject(text)
      if (parsed === null) {
        drop(4002, 'invalid message')
        return
      }
      if (stage === 'hello') {
        if (parsed.type !== 'hello' || parsed.protocolVersion !== PROTOCOL_VERSION || !safeId(parsed.rendererId, 128)) {
          drop(4002, 'invalid hello')
          return
        }
        const started = this.#pairing.challenge(parsed.keyId, parsed.rendererId, parsed.clientNonce, () => this.rendererConnected)
        if (typeof started === 'string') {
          this.#reportRejectedPairing(started === 'RENDERER_ALREADY_PAIRED'
            ? 'the boot ticket was presented while a renderer is paired' : 'unknown or already rotated key')
          // Dropped before the answer is written: whatever arrives meanwhile is ignored.
          stage = 'dropped'
          clearTimeout(pairingTimer)
          socket.send(JSON.stringify({ type: 'pairing.rejected', protocolVersion: PROTOCOL_VERSION, code: started }),
            () => drop(4003, 'pairing key not accepted'))
          return
        }
        challenge = started
        stage = 'auth'
        rendererId = parsed.rendererId
        clientNonce = parsed.clientNonce as string
        clearTimeout(pairingTimer)
        pairingTimer = setTimeout(() => drop(4000, 'pairing timeout'), PAIRING_TIMEOUT_MS - HELLO_TIMEOUT_MS)
        socket.send(JSON.stringify({ type: 'challenge', protocolVersion: PROTOCOL_VERSION, rendererId,
          serverNonce: challenge.serverNonce, serverProof: challenge.serverProof }))
        return
      }
      // Accepting changes the pairing keys. A socket that is already closing
      // (its peer hung up, or a timeout fired) must not get that far.
      if (socket.readyState !== WebSocket.OPEN) {
        drop(4000, 'socket closed during pairing')
        return
      }
      const accepted = parsed.type === 'auth' && parsed.protocolVersion === PROTOCOL_VERSION &&
        parsed.rendererId === rendererId ? challenge!.accept(parsed.proof) : null
      if (accepted === null) {
        this.#reportRejectedPairing('invalid proof')
        drop(4003, 'pairing proof rejected')
        return
      }
      // The socket stays among the unpaired ones and does not take the seat yet:
      // a program that passes the handshake along and then withholds "ready"
      // would otherwise occupy it. The renderer answers "ready" with frames of
      // its own at once; the first valid one, within the deadline, seats it.
      clearTimeout(pairingTimer)
      pairingTimer = setTimeout(() => drop(4000, 'no frame after ready'), FIRST_FRAME_TIMEOUT_MS)
      stage = 'confirming'
      seat = accepted
      sealer = new FrameSealer(accepted.session.hostToRenderer, 'host-to-renderer')
      opener = new FrameOpener(accepted.session.rendererToHost, 'renderer-to-host')
      rotation = { nextKey: accepted.nextKey, clientNonce, serverNonce: challenge!.serverNonce }
      // The first frame: a relay that only forwarded the handshake cannot produce it.
      sendFrame({
        type: 'ready',
        protocolVersion: PROTOCOL_VERSION,
        rendererId,
        generation: accepted.generation,
        // The renderer creates its approval executor only when this is true.
        approvals: this.#approvalsEnabled,
      })
    })
    socket.once('close', () => {
      stage = 'dropped'
      clearTimeout(pairingTimer)
      clearInterval(heartbeat)
      this.#unpaired.delete(socket)
      if (this.#connection?.socket === socket) {
        this.#replaceConnection(null, 'RENDERER_DISCONNECTED', 'DSH renderer companion disconnected')
      }
    })
    socket.once('error', () => clearTimeout(pairingTimer))
  }

  #handlePairedMessage(
    socket: WebSocket,
    parsed: Record<string, unknown>,
    rendererId: string,
    sendFrame: (message: unknown) => void,
    rotation: { nextKey: string; clientNonce: string; serverNonce: string } | null,
    rotationDone: () => void,
  ): void {
    {
      if (parsed.type === 'rotated') {
        // Independent of which socket is current: it only retires the older key.
        if (rotation !== null && parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === rendererId &&
            this.#pairing.confirm(rotation.nextKey, rotation.clientNonce, rotation.serverNonce, parsed.proof)) {
          rotationDone()
          sendFrame({ type: 'rotation.confirmed', protocolVersion: PROTOCOL_VERSION, rendererId })
        }
        return
      }

      const current = this.#connection
      if (current?.socket === socket && parsed.type === 'approval.result' &&
          parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === current.rendererId &&
          parsed.generation === current.generation && safeId(parsed.requestId, 128)) {
        const pending = this.#approvalRpcs.get(parsed.requestId)
        if (!pending || pending.connection !== current) return
        this.#settleApproval(parsed.requestId, this.#parseApprovalResult(parsed.result, pending) ??
          this.#approvalFailure(pending.sessionId, 'INVALID_APPROVAL_RESULT'))
        return
      }
      if (current?.socket === socket && parsed.type === 'question.result' &&
          parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === current.rendererId &&
          parsed.generation === current.generation && safeId(parsed.requestId, 128)) {
        const pending = this.#questionRpcs.get(parsed.requestId)
        if (!pending || pending.connection !== current) return
        this.#settleQuestion(parsed.requestId, this.#parseQuestionResult(parsed.result, pending) ??
          this.#questionFailure(pending.sessionId, 'INVALID_QUESTION_RESULT'))
        return
      }
      if (current?.socket === socket && parsed.type === 'read.result' &&
          parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === current.rendererId &&
          parsed.generation === current.generation && safeId(parsed.requestId, 128)) {
        const pending = this.#markReadRpcs.get(parsed.requestId)
        if (!pending || pending.connection !== current) return
        this.#settleMarkRead(parsed.requestId, this.#parseMarkReadResult(parsed.result, pending) ??
          { protocolVersion: PROTOCOL_VERSION, sessionId: pending.command.sessionId, status: 'unavailable',
            error: { code: 'INVALID_MARK_READ_RESULT', message: 'INVALID_MARK_READ_RESULT' } })
        return
      }
      if (current?.socket === socket && parsed.type === 'capabilities' &&
          parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === current.rendererId) {
        // Kept apart from the session snapshot so an unexpected value can never
        // invalidate the catalog. Invalid reports are ignored.
        const value = parsed.capabilities
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          const record = value as Record<string, unknown>
          if (capabilityState(record.composer) && capabilityState(record.approvals)) {
            this.#capabilities = { composer: record.composer, approvals: record.approvals,
              ...(capabilityState(record.questions) ? { questions: record.questions } : {}),
              ...(capabilityState(record.markRead) ? { markRead: record.markRead } : {}) }
          }
        }
        return
      }
      if (current?.socket === socket && parsed.type === 'snapshot' &&
          parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === current.rendererId) {
        this.#snapshot = this.#parseSnapshot(parsed)
        if (this.#snapshot !== null) {
          this.#snapshotErrorStage = undefined
          this.#settleSnapshotRefresh(this.#snapshot)
        }
        return
      }
      if (current?.socket === socket && parsed.type === 'snapshot.error' &&
          parsed.protocolVersion === PROTOCOL_VERSION && parsed.rendererId === current.rendererId &&
          typeof parsed.requestId === 'string' && parsed.requestId === this.#snapshotRefresh?.requestId) {
        this.#snapshotErrorStage = typeof parsed.stage === 'string' &&
          ['sessions', 'workspaces', 'current', 'statuses', 'projection', 'send'].includes(parsed.stage)
          ? parsed.stage as CompanionSnapshotErrorStage : 'projection'
        this.#settleSnapshotRefresh(null)
        return
      }
      if (current?.socket !== socket || parsed.type !== 'completion' ||
          parsed.protocolVersion !== PROTOCOL_VERSION || parsed.rendererId !== current.rendererId ||
          !safeId(parsed.commandId)) return
      const pending = this.#pending.get(parsed.commandId)
      if (pending === undefined || pending.connection !== current) return
      const result = this.#parseResult(parsed.result)
      this.#settle(parsed.commandId, result ?? unavailable('INVALID_RENDERER_RESULT', 'DSH renderer returned an invalid result'))
    }
  }

  #messageText(data: RawData): string | null {
    try {
      if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
      if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8')
      return data.toString('utf8')
    } catch {
      return null
    }
  }

  #parseJsonObject(text: string): Record<string, unknown> | null {
    try {
      const value: unknown = JSON.parse(text)
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
    } catch {
      return null
    }
  }

  #parseResult(value: unknown): CommandExecutionResult | null {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const result = value as Record<string, unknown>
    if (result.status !== 'applied' && result.status !== 'rejected' && result.status !== 'unavailable') return null
    if (result.actualActiveSessionId !== null && typeof result.actualActiveSessionId !== 'string') return null
    if (result.code !== undefined && !safeId(result.code, 128)) return null
    if (result.message !== undefined && (typeof result.message !== 'string' || result.message.length > 512)) return null
    return result as unknown as CommandExecutionResult
  }

  #parseSnapshot(value: Record<string, unknown>): CompanionSessionSnapshot | null {
    const now = Date.now()
    const sampledAt = typeof value.sampledAt === 'string' ? Date.parse(value.sampledAt) : NaN
    if (!Number.isFinite(sampledAt) || sampledAt > now + 1_000 || now - sampledAt > 15_000 ||
        typeof value.ready !== 'boolean' || !Array.isArray(value.sessions) || value.sessions.length > 32) return null
    const seen = new Set<string>()
    const sessions: CompanionSessionSnapshot['sessions'][number][] = []
    for (const item of value.sessions) {
      if (item === null || typeof item !== 'object' ||
          typeof item.sessionId !== 'string' || !/^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(item.sessionId) ||
          seen.has(item.sessionId) || typeof item.title !== 'string' || item.title.length > 512 ||
          typeof item.cwd !== 'string' || item.cwd.length > 4_096 ||
          typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt)) ||
          (item.execution !== 'running' && item.execution !== 'idle')) return null
      seen.add(item.sessionId)
      // Optional and display-only: an unknown value drops the field, never the row.
      const waiting = validSessionWaiting(item.waiting) ? item.waiting : undefined
      sessions.push({ sessionId: item.sessionId, title: item.title, cwd: item.cwd,
        updatedAt: item.updatedAt, execution: item.execution, ...(waiting === undefined ? {} : { waiting }) })
    }
    return { sampledAt: value.sampledAt as string, ready: value.ready, sessions }
  }

  #settle(commandId: string, result: CommandExecutionResult): void {
    const pending = this.#pending.get(commandId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    if (pending.abort && pending.signal) pending.signal.removeEventListener('abort', pending.abort)
    this.#pending.delete(commandId)
    pending.resolve(result)
  }

  #settleSnapshotRefresh(snapshot: CompanionSessionSnapshot | null): void {
    const pending = this.#snapshotRefresh
    if (pending === null) return
    clearTimeout(pending.timer)
    this.#snapshotRefresh = null
    pending.resolve(snapshot)
  }

  #replaceConnection(next: RendererConnection | null, code: string, message: string): void {
    const previous = this.#connection
    this.#connection = next
    this.#snapshot = null
    this.#snapshotErrorStage = undefined
    this.#capabilities = null
    this.#settleSnapshotRefresh(null)
    if (previous !== null && previous !== next) {
      for (const [requestId, pending] of this.#approvalRpcs) {
        if (pending.connection === previous) this.#settleApproval(requestId, this.#approvalFailure(pending.sessionId, code))
      }
      for (const [requestId, pending] of this.#questionRpcs) {
        if (pending.connection === previous) this.#settleQuestion(requestId, this.#questionFailure(pending.sessionId, code))
      }
      for (const [requestId, pending] of this.#markReadRpcs) {
        if (pending.connection === previous) {
          this.#settleMarkRead(requestId, { protocolVersion: PROTOCOL_VERSION, sessionId: pending.command.sessionId,
            status: 'unavailable', error: { code, message: code } })
        }
      }
      for (const [commandId, pending] of this.#pending) {
        if (pending.connection === previous) this.#settle(commandId, unavailable(code, message))
      }
      if (previous.socket.readyState === WebSocket.OPEN) previous.socket.close(4001, 'replaced')
    }
  }
}

export function createHostToClientTransport(pairing?: RendererPairing, options: { approvals?: boolean } = {}): RendererRelayTransport {
  return new RendererRelayTransport({ ...(pairing === undefined ? {} : { pairing }), approvals: options.approvals === true })
}
