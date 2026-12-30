/** The DSH release this build was verified against (installed archive, `pnpm run compat`).
 * The type-only devDependencies may lag behind it; see README "Build and qualification". */
export const BASELINE_RUNTIME = '0.4.0-rc.1'
export const PROTOCOL_VERSION = '2' as const
export const APPLICATION_ID = 'deepseek-harness-desktop' as const
export const SESSIONS_PATH = '/v1/sessions' as const
export const COMMAND_PATH = '/v1/command' as const
export const HEALTH_PATH = '/v1/health' as const
export const APPROVALS_PATH = '/v1/approvals' as const
export const APPROVAL_RESPONSE_PATH = '/v1/approvals/respond' as const
/** Unauthenticated first step of the challenge-response handshake (0.1.8+). */
export const AUTH_CHALLENGE_PATH = '/v1/auth/challenge' as const
/** This package's version; a test keeps it equal to package.json. */
export const COMPANION_VERSION = '0.2.2'

export interface AuthChallengeResponse {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly scheme: 'hmac-sha256-v1'
  readonly companionVersion: string
  readonly challengeId: string
  readonly serverNonce: string
  readonly expiresInMs: number
  readonly serverProof: string
}

export const QUESTIONS_PATH = '/v1/questions' as const
export const QUESTION_RESPONSE_PATH = '/v1/questions/respond' as const
export const MARK_READ_PATH = '/v1/sessions/read' as const

/** Clears Desktop's "finished, not yet looked at" mark of one Session. */
export interface MarkReadCommand {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly commandId: string
  readonly sessionId: string
}

/**
 * `unsupported`: this Desktop build does not keep the mark where this companion
 * expects it; nothing was changed. `cleared` is false when it was already read.
 */
export interface MarkReadRpcResult {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly sessionId: string
  readonly status: 'ok' | 'unsupported' | 'rejected' | 'unavailable'
  readonly commandId?: string
  readonly cleared?: boolean
  readonly error?: CompanionError
}

export function parseMarkReadCommand(value: unknown): MarkReadCommand | null {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['protocolVersion', 'commandId', 'sessionId']))) return null
  if (value.protocolVersion !== PROTOCOL_VERSION || typeof value.commandId !== 'string' ||
      value.commandId.length > 128 || !COMMAND_ID_PATTERN.test(value.commandId) ||
      !validApprovalSessionId(value.sessionId)) return null
  return { protocolVersion: PROTOCOL_VERSION, commandId: value.commandId, sessionId: value.sessionId }
}

/** Why a listed task waits for the user. Optional on a session row; absent means not waiting. */
export const SESSION_WAITING_STATES = ['approval', 'question', 'plan-review', 'input', 'reply'] as const
export type CompanionSessionWaiting = typeof SESSION_WAITING_STATES[number]

export function validSessionWaiting(value: unknown): value is CompanionSessionWaiting {
  return typeof value === 'string' && (SESSION_WAITING_STATES as readonly string[]).includes(value)
}

// Separate endpoints deliberately leave all protocol-2 composer commands unchanged.
export interface PendingApprovalObservation {
  readonly observationId: string
  readonly requestId: string
  readonly sessionId: string
  readonly rendererId: string
  readonly generation: number
  readonly expiresAt: string
  /** Exact JSON context, never shortened display copy. Includes full tool arguments. */
  readonly context: string
}

export interface ApprovalResponseCommand extends PendingApprovalObservation {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly commandId: string
  readonly decision: 'allow' | 'deny'
}

export interface ApprovalRpcResult {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly sessionId: string
  readonly status: 'ok' | 'rejected' | 'unavailable'
  readonly approvals?: readonly PendingApprovalObservation[]
  readonly commandId?: string
  readonly error?: CompanionError
}

export function validApprovalSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value)
}

export function parseApprovalResponse(value: unknown): ApprovalResponseCommand | null {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['protocolVersion', 'commandId', 'decision',
    'observationId', 'requestId', 'sessionId', 'rendererId', 'generation', 'expiresAt', 'context']))) return null
  if (value.protocolVersion !== PROTOCOL_VERSION || (value.decision !== 'allow' && value.decision !== 'deny') ||
      !validApprovalSessionId(value.sessionId) || !Number.isSafeInteger(value.generation) || Number(value.generation) < 1) return null
  for (const key of ['commandId', 'observationId', 'requestId', 'rendererId']) {
    if (typeof value[key] !== 'string' || value[key].length > 128 || !COMMAND_ID_PATTERN.test(value[key])) return null
  }
  const expiry = typeof value.expiresAt === 'string' ? Date.parse(value.expiresAt) : NaN
  if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 30_000 ||
      typeof value.context !== 'string' || value.context.length === 0 || value.context.length > 12_000) return null
  return value as unknown as ApprovalResponseCommand
}

/** Limits of the question endpoints. Labels are answer values and are never shortened. */
export const QUESTION_LIMITS = {
  maxQuestions: 8,
  maxOptions: 16,
  maxSelected: 16,
  maxLabelChars: 512,
  maxQuestionIdChars: 256,
  maxRequestIdChars: 256,
  maxContextChars: 12_000,
} as const

export interface PendingQuestionOption {
  /** Original DSH option label, including any "(Recommended)" suffix. Echo it unchanged. */
  readonly label: string
  readonly description?: string
}

export interface PendingQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly multiSelect: boolean
  readonly options: readonly PendingQuestionOption[]
}

/** One open ask_user_question / plan-review card of a listed task. */
export interface PendingQuestionObservation {
  readonly observationId: string
  /** DSH card key, `question:<sessionId>:<callId>`. */
  readonly requestId: string
  readonly sessionId: string
  readonly rendererId: string
  readonly generation: number
  readonly expiresAt: string
  readonly kind: 'question' | 'plan-review'
  /** True only when every question offers 1..16 options and needs no free text. */
  readonly answerable: boolean
  readonly questions: readonly PendingQuestionItem[]
  /** Exact JSON of identity and full question content, never shortened. */
  readonly context: string
}

export interface QuestionAnswerSelection {
  readonly id: string
  readonly selected: readonly string[]
}

export interface QuestionResponseCommand extends Pick<PendingQuestionObservation,
  'observationId' | 'requestId' | 'sessionId' | 'rendererId' | 'generation' | 'expiresAt' | 'context'> {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly commandId: string
  /** Exactly one entry per question; free-text answers are not supported here. */
  readonly answers: readonly QuestionAnswerSelection[]
}

export interface QuestionRpcResult {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly sessionId: string
  readonly status: 'ok' | 'rejected' | 'unavailable'
  readonly questions?: readonly PendingQuestionObservation[]
  readonly commandId?: string
  readonly error?: CompanionError
}

const QUESTION_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/u

function boundedText(value: unknown, minimum: number, maximum: number): value is string {
  return typeof value === 'string' && value.length >= minimum && value.length <= maximum
}

/** Identity fields shared by an observation and its response command. */
function validQuestionIdentity(value: Record<string, unknown>): boolean {
  if (!validApprovalSessionId(value.sessionId) || !Number.isSafeInteger(value.generation) || Number(value.generation) < 1) return false
  for (const key of ['observationId', 'rendererId']) {
    if (typeof value[key] !== 'string' || value[key].length > 128 || !COMMAND_ID_PATTERN.test(value[key])) return false
  }
  if (!boundedText(value.requestId, 1, QUESTION_LIMITS.maxRequestIdChars) || !QUESTION_REQUEST_ID_PATTERN.test(value.requestId)) return false
  const expiry = typeof value.expiresAt === 'string' ? Date.parse(value.expiresAt) : NaN
  return Number.isFinite(expiry) && expiry > Date.now() && expiry <= Date.now() + 30_000 &&
    boundedText(value.context, 1, QUESTION_LIMITS.maxContextChars)
}

export function parseQuestionResponse(value: unknown): QuestionResponseCommand | null {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['protocolVersion', 'commandId', 'answers',
    'observationId', 'requestId', 'sessionId', 'rendererId', 'generation', 'expiresAt', 'context']))) return null
  if (value.protocolVersion !== PROTOCOL_VERSION || typeof value.commandId !== 'string' || value.commandId.length > 128 ||
      !COMMAND_ID_PATTERN.test(value.commandId) || !validQuestionIdentity(value)) return null
  if (!Array.isArray(value.answers) || value.answers.length < 1 || value.answers.length > QUESTION_LIMITS.maxQuestions) return null
  const answers: QuestionAnswerSelection[] = []
  for (const answer of value.answers as unknown[]) {
    if (!isRecord(answer) || !hasOnlyKeys(answer, new Set(['id', 'selected'])) ||
        !boundedText(answer.id, 1, QUESTION_LIMITS.maxQuestionIdChars) || !Array.isArray(answer.selected) ||
        answer.selected.length > QUESTION_LIMITS.maxSelected ||
        !answer.selected.every(label => boundedText(label, 1, QUESTION_LIMITS.maxLabelChars))) return null
    answers.push({ id: answer.id, selected: [...answer.selected as string[]] })
  }
  return { protocolVersion: PROTOCOL_VERSION, commandId: value.commandId, observationId: value.observationId as string,
    requestId: value.requestId as string, sessionId: value.sessionId as string, rendererId: value.rendererId as string,
    generation: value.generation as number, expiresAt: value.expiresAt as string, context: value.context as string, answers }
}

/** Strict shape check of a renderer-reported observation; returns a fresh copy. */
export function parseQuestionObservation(value: unknown): PendingQuestionObservation | null {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['observationId', 'requestId', 'sessionId', 'rendererId',
    'generation', 'expiresAt', 'kind', 'answerable', 'questions', 'context'])) || !validQuestionIdentity(value)) return null
  if ((value.kind !== 'question' && value.kind !== 'plan-review') || typeof value.answerable !== 'boolean' ||
      !Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > QUESTION_LIMITS.maxQuestions) return null
  const questions: PendingQuestionItem[] = []
  for (const item of value.questions as unknown[]) {
    if (!isRecord(item) || !hasOnlyKeys(item, new Set(['id', 'question', 'header', 'detail', 'multiSelect', 'options'])) ||
        !boundedText(item.id, 1, QUESTION_LIMITS.maxQuestionIdChars) || typeof item.question !== 'string' ||
        (item.header !== undefined && typeof item.header !== 'string') ||
        (item.detail !== undefined && typeof item.detail !== 'string') || typeof item.multiSelect !== 'boolean' ||
        !Array.isArray(item.options) || item.options.length > 64) return null
    const options: PendingQuestionOption[] = []
    for (const option of item.options as unknown[]) {
      if (!isRecord(option) || !hasOnlyKeys(option, new Set(['label', 'description'])) || typeof option.label !== 'string' ||
          (option.description !== undefined && typeof option.description !== 'string')) return null
      options.push({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })
    }
    questions.push({ id: item.id, question: item.question,
      ...(item.header === undefined ? {} : { header: item.header }),
      ...(item.detail === undefined ? {} : { detail: item.detail }),
      multiSelect: item.multiSelect, options })
  }
  return { observationId: value.observationId as string, requestId: value.requestId as string,
    sessionId: value.sessionId as string, rendererId: value.rendererId as string, generation: value.generation as number,
    expiresAt: value.expiresAt as string, kind: value.kind, answerable: value.answerable, questions,
    context: value.context as string }
}

export const COMPANION_OPERATIONS = ['focus', 'draft', 'clear', 'submit'] as const
export type CompanionOperation = typeof COMPANION_OPERATIONS[number]

export interface CompanionCommand {
  protocolVersion: typeof PROTOCOL_VERSION
  commandId: string
  expiresAt: string
  sessionId: string
  operation: CompanionOperation
  text?: string
}

export interface RequestedCommand {
  sessionId: string
  operation: CompanionOperation
}

export type CompanionStatus = 'ok' | 'rejected' | 'unavailable'

export interface CompanionError {
  code: string
  message: string
}

export interface CompanionResponse {
  protocolVersion: typeof PROTOCOL_VERSION
  commandId: string
  requested: RequestedCommand
  actual: {
    activeSessionId: string | null
  }
  status: CompanionStatus
  replayed: boolean
  error?: CompanionError
}

export interface ProtocolErrorResponse {
  protocolVersion: typeof PROTOCOL_VERSION
  error: CompanionError
}

export type CompanionSnapshotErrorStage =
  'sessions' | 'workspaces' | 'current' | 'statuses' | 'projection' | 'send'

export interface CompanionHealthResponse {
  protocolVersion: typeof PROTOCOL_VERSION
  status: 'ready' | 'degraded'
  rendererConnected: boolean
  startedAt: string
  applicationId: typeof APPLICATION_ID
  snapshotFresh: boolean
  lastSnapshotAt: string | null
  snapshotAgeMs: number | null
  snapshotErrorStage?: CompanionSnapshotErrorStage
  /** Running DSH version as read by the Host, or null when it could not be read. */
  runtimeVersion: string | null
  /** DSH version this companion build was compiled and tested against. */
  baselineRuntime: string
  /** Renderer self-report; null while no renderer is connected. Display only. */
  capabilities: {
    composer: CompanionCapabilityState
    approvals: CompanionCapabilityState
    /** Absent only when an older renderer build reported capabilities. */
    questions?: CompanionCapabilityState
    /** 0.1.10+: whether a finished Session can be marked read. */
    markRead?: CompanionCapabilityState
  } | null
  /** Version of this companion package. */
  companionVersion: string
  /** Bind attempts that failed before the listener came up, and the last error code. */
  listener: { failedAttempts: number; lastErrorCode: string | null }
  /** Whether this Host answers the approval endpoints (plugin setting `approvals`, off by default). */
  approvalsEnabled: boolean
}

/** Error code of the signed refusal the approval endpoints give while the setting is off. */
export const APPROVALS_DISABLED_CODE = 'APPROVALS_DISABLED' as const

export type CompanionCapabilityState = 'ok' | 'missing' | 'unobserved'

export interface CompanionSession {
  sessionId: string
  title: string
  cwd: string
  updatedAt: string
  execution: 'running' | 'idle'
  /** Present only while the task waits for the user; older companions omit it. */
  waiting?: CompanionSessionWaiting
}

export interface CompanionSessionSnapshot {
  sampledAt: string
  ready: boolean
  sessions: readonly CompanionSession[]
}

export interface CompanionSessionsResponse extends CompanionSessionSnapshot {
  protocolVersion: typeof PROTOCOL_VERSION
  applicationId: typeof APPLICATION_ID
}

export interface ProtocolLimits {
  maxCommandIdChars: number
  maxSessionIdChars: number
  maxDraftChars: number
}

export const DEFAULT_PROTOCOL_LIMITS: ProtocolLimits = {
  maxCommandIdChars: 128,
  maxSessionIdChars: 512,
  maxDraftChars: 8_192,
}

export type ParseCommandResult =
  | { ok: true; command: CompanionCommand }
  | { ok: false; code: string; message: string }

const COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u
const SESSION_ID_PATTERN = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key))
}

function isSafeIdentifier(value: string, maximum: number): boolean {
  return value.length > 0
    && value.length <= maximum
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

export function parseCompanionCommand(
  value: unknown,
  limits: ProtocolLimits = DEFAULT_PROTOCOL_LIMITS,
): ParseCommandResult {
  if (!isRecord(value)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'request body must be a JSON object' }
  }

  const allowedKeys = new Set(['protocolVersion', 'commandId', 'expiresAt', 'sessionId', 'operation', 'text'])
  if (!hasOnlyKeys(value, allowedKeys)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'request contains unsupported fields' }
  }

  if (value.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, code: 'UNSUPPORTED_PROTOCOL', message: `protocolVersion must be ${PROTOCOL_VERSION}` }
  }

  if (
    typeof value.commandId !== 'string'
    || value.commandId.length > limits.maxCommandIdChars
    || !COMMAND_ID_PATTERN.test(value.commandId)
  ) {
    return { ok: false, code: 'INVALID_COMMAND_ID', message: 'commandId is invalid' }
  }

  const expiresAtMs = typeof value.expiresAt === 'string' ? Date.parse(value.expiresAt) : Number.NaN
  const nowMs = Date.now()
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs || expiresAtMs > nowMs + 60_000) {
    return { ok: false, code: 'COMMAND_EXPIRED', message: 'expiresAt must be within the next 60 seconds' }
  }

  if (typeof value.sessionId !== 'string' || !isSafeIdentifier(value.sessionId, limits.maxSessionIdChars)
      || !SESSION_ID_PATTERN.test(value.sessionId)) {
    return { ok: false, code: 'INVALID_SESSION_ID', message: 'sessionId is invalid' }
  }

  if (typeof value.operation !== 'string' || !COMPANION_OPERATIONS.includes(value.operation as CompanionOperation)) {
    return { ok: false, code: 'INVALID_OPERATION', message: 'operation must be focus, draft, clear, or submit' }
  }

  const operation = value.operation as CompanionOperation
  if (operation === 'draft') {
    if (typeof value.text !== 'string' || value.text.length > limits.maxDraftChars || /[\uE100-\uE11D\uFFFC]/u.test(value.text)) {
      return { ok: false, code: 'INVALID_DRAFT', message: 'draft text is missing or too large' }
    }
  } else if ('text' in value) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'text is allowed only for the draft operation' }
  }

  return {
    ok: true,
    command: {
      protocolVersion: PROTOCOL_VERSION,
      commandId: value.commandId,
      expiresAt: value.expiresAt as string,
      sessionId: value.sessionId,
      operation,
      ...(operation === 'draft' ? { text: value.text as string } : {}),
    },
  }
}

export function commandFingerprint(command: CompanionCommand): string {
  return JSON.stringify([
    command.protocolVersion,
    command.expiresAt,
    command.sessionId,
    command.operation,
    command.text ?? null,
  ])
}
