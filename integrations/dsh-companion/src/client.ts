import type { Context } from '@deepseek-ai/cordis'
import type { InputActions, InputState as InstalledInputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UiWorkspace as InstalledUiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { UiSession as InstalledUiSession } from '@deepseek-ai/dsh-client-ui-session/client'
import type { CommandExecutionResult, ExactSessionExecutor } from './execution.js'
import type { CompanionCommand, PendingApprovalObservation, ApprovalResponseCommand, ApprovalRpcResult,
  CompanionSessionWaiting, PendingQuestionItem, PendingQuestionObservation, QuestionResponseCommand,
  QuestionRpcResult, MarkReadRpcResult } from './protocol.js'

const PROTOCOL_VERSION = '2'
const RENDERER_SOCKET_PATH = '/v1/renderer'
const RENDERER_SUBPROTOCOL = 'vibecoding-v3'
/** The Host must finish pairing within this time of the socket opening. */
const PAIRING_TIMEOUT_MS = 2_000
/**
 * The Host sends a frame at least every 5 seconds. Without a valid one for this
 * long the socket is given up, even if it still looks open: whatever holds it
 * open is not the Host.
 */
const HOST_SILENCE_TIMEOUT_MS = 15_000
const HOST_SILENCE_CHECK_MS = 5_000
/** After giving up on a socket, reconnect this long after asking it to close, closed or not. */
const CLOSE_GRACE_MS = 3_000
/** The Host waits at most 2 seconds for an approval answer; a request claiming more is not from this protocol. */
const APPROVAL_REQUEST_MAX_WAIT_MS = 2_000
/** How long keys handed to the next module instance stay in the page global. */
const HANDOVER_LIFETIME_MS = 5_000
const DEFAULT_TIMEOUT_MS = 2_000
const DEFAULT_POLL_INTERVAL_MS = 20
const DSH_COMPANION_BOOT_GLOBAL = '__VIBECODING_DSH_COMPANION__'
const DSH_COMPANION_CLIENT_READY_GLOBAL = '__VIBECODING_DSH_COMPANION_CLIENT_READY__'

// DSH 0.4 provides the status table as the associated service `uiSession:sessionStatus`
// (dsh-client-ui-session-status). Cordis refuses `ctx.uiSession.sessionStatus` unless a
// plugin injects that key, so it is required here.
export const inject = ['uiWorkspace', 'uiSession', 'uiSession:sessionStatus', 'conversation', 'sessions', 'workspaces'] as const
export const CLIENT_EXECUTOR_SERVICE = 'dshCompanionExecutor' as const

export interface ComposerInputActions extends Pick<InputActions, 'setDraft' | 'submit'> {}

export interface UiSessionBinding {
  readonly key: string
  readonly ctx: Context
  readonly hooks: {
    readonly input: {
      getSnapshot(): {
        readonly draft: InstalledInputState['draft']
        readonly phase: InstalledInputState['phase']
      }
    }
  }
  readonly props: {
    readonly sessionId: string
    readonly inputActions: ComposerInputActions
  }
}

export interface UiWorkspaceService extends Pick<InstalledUiWorkspace, 'openSession'> {}

export interface UiSessionService {
  readonly adapter: {
    readonly current: {
      getSnapshot(): UiSessionBinding | null | undefined
    }
  }
}

export interface ClientExecutorServices {
  readonly uiWorkspace: UiWorkspaceService
  readonly uiSession: UiSessionService
  /** When present, navigation is limited to Sessions the Watch catalog may list.
   * 'pending' (catalog not ready yet) is transient; 'unlisted' is definite. */
  readonly catalog?: { lookup(sessionId: string): 'listed' | 'unlisted' | 'pending' }
}

export interface ClientExecutorOptions {
  timeoutMs?: number
  pollIntervalMs?: number
}

export interface DesktopCatalog {
  readonly phase: 'ready' | 'pending'
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, {
    readonly id: string; readonly displayTitle: string; readonly blank: boolean
    readonly origin?: string; readonly cwd?: string; readonly running: boolean; readonly updatedAt: number
  }>>
}

export interface DesktopWorkspaceCatalog {
  readonly archivedSessionIds: readonly string[]
  readonly items: readonly {
    readonly workspaceId: string
    readonly path: string
    readonly title: string
    readonly sessionIds: readonly string[]
  }[]
}

function cleanCatalogTitle(value: string, maximum: number): string {
  return value.replace(/\s+/gu, ' ').trim().slice(0, maximum)
}

function workspaceDisplayTitle(workspace: DesktopWorkspaceCatalog['items'][number]): string {
  const officialTitle = cleanCatalogTitle(workspace.title, 96)
  if (officialTitle.length > 0) return officialTitle
  // Official Workspace titles should be present. The basename is a bounded,
  // non-sensitive fallback that still distinguishes a deployment without
  // exposing its complete local path to the Watch.
  const pathParts = workspace.path.split(/[\\/]+/u).filter(Boolean)
  return cleanCatalogTitle(pathParts.at(-1) ?? '', 96)
}

function sessionWorkspaceTitles(workspaces: DesktopWorkspaceCatalog): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  // Workspace labels only decorate task titles. A missing or malformed
  // Workspace projection must not turn the whole catalog into a snapshot error.
  if (!Array.isArray(workspaces.items)) return result
  for (const workspace of workspaces.items) {
    if (workspace === null || typeof workspace !== 'object' || typeof workspace.title !== 'string' ||
        typeof workspace.path !== 'string' || !Array.isArray(workspace.sessionIds)) continue
    const title = workspaceDisplayTitle(workspace)
    if (title.length === 0) continue
    for (const sessionId of workspace.sessionIds) {
      // Preserve the official Workspace ordering if a corrupt projection ever
      // associates one Session with more than one Workspace.
      if (!result.has(sessionId)) result.set(sessionId, title)
    }
  }
  return result
}

function taskDisplayTitle(sessionTitle: string, workspaceTitle: string | undefined): string {
  const title = cleanCatalogTitle(sessionTitle, 512)
  if (workspaceTitle === undefined || workspaceTitle.length === 0) return title
  return `${workspaceTitle} · ${title}`.slice(0, 512)
}

export interface DesktopSessionStatus {
  readonly running: boolean | undefined
  /** Official value is the published composer takeover (`{ kind, ... }`); read defensively. */
  readonly pendingInteraction?: unknown
  /** Stop observed outside the main view and not yet acknowledged. */
  readonly completionUnread?: boolean
}

function questionsCarryApprovalIntent(questions: unknown): boolean {
  if (!Array.isArray(questions)) return false
  // Bounded scan; the answerable path refuses batches above 8 questions anyway.
  for (const item of questions.slice(0, 64) as unknown[]) {
    const intent = item !== null && typeof item === 'object' ? (item as { intent?: unknown }).intent : undefined
    if (intent !== null && typeof intent === 'object' && (intent as { kind?: unknown }).kind === 'approval') return true
  }
  return false
}

/** Why the task waits for the user, or undefined. Never throws into the projection. */
export function sessionWaiting(status: DesktopSessionStatus | undefined, running: boolean): CompanionSessionWaiting | undefined {
  try {
    const pending = status?.pendingInteraction
    if (pending !== undefined && pending !== null) {
      if (typeof pending !== 'object') return 'input'
      const kind = (pending as { kind?: unknown }).kind
      // A read-only review card replays a settled question; nothing waits on it.
      const review = (kind === 'question' || kind === 'plan-review') && (pending as { review?: unknown }).review !== undefined
      if (!review) {
        // A question carrying an approval intent (for example an app authorization
        // card) is a permission decision to the user, and is only answerable in Desktop.
        if (kind === 'question' && questionsCarryApprovalIntent((pending as { questions?: unknown }).questions)) return 'approval'
        return kind === 'approval' || kind === 'question' || kind === 'plan-review' ? kind : 'input'
      }
    }
    return status?.completionUnread === true && !running ? 'reply' : undefined
  } catch {
    return 'input'
  }
}

export function projectDesktopCatalog(list: DesktopCatalog, workspaces: DesktopWorkspaceCatalog, current?: string,
  statuses: ReadonlyMap<string, DesktopSessionStatus> = new Map()) {
  const archived = new Set(workspaces.archivedSessionIds)
  const workspaceTitles = sessionWorkspaceTitles(workspaces)
  return list.ids.map(id => list.byId[id]).filter((row): row is DesktopCatalog['byId'][string] =>
    row !== undefined && row.origin !== 'subagent' && !archived.has(row.id) &&
    (!row.blank || row.id === current) && typeof row.displayTitle === 'string' &&
    Number.isFinite(row.updatedAt) && Math.abs(row.updatedAt) <= 8_640_000_000_000_000)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, 32).map(row => {
      const status = statuses.get(row.id)
      const running = Boolean(status?.running ?? row.running)
      const waiting = sessionWaiting(status, running)
      return { sessionId: row.id,
        title: taskDisplayTitle(row.displayTitle, workspaceTitles.get(row.id)),
        cwd: (row.cwd ?? '').slice(0, 4_096), updatedAt: new Date(row.updatedAt).toISOString(),
        execution: running ? 'running' as const : 'idle' as const,
        ...(waiting === undefined ? {} : { waiting }) }
    })
}

export interface ClientConfig extends ClientExecutorOptions {
  port?: number
  /** Pairing key: the Host's boot ticket, or the newest key a previous instance derived. */
  rendererToken?: string
  /** The key before `rendererToken`, kept until the Host confirms the rotation. */
  rendererTokenFallback?: string
  /** The Host's boot ticket, when `rendererToken` is a newer key handed over by a previous instance. */
  bootTicket?: string
  bootId?: string
}

type ClientBootstrap = Partial<Pick<ClientConfig, 'port' | 'rendererToken' | 'rendererTokenFallback' | 'bootTicket' | 'bootId'>>

/**
 * The boot ticket of this page, kept where no other script can read it. The Host
 * accepts it only while no renderer is paired, which is exactly the situation of
 * a module instance that starts with nothing else.
 */
let rememberedBootTicket: string | undefined

/**
 * Read the injected bootstrap and remove it from the page global in the same
 * step, so the pairing key is not left where any later script can read it.
 */
function takeClientBootstrap(): ClientBootstrap {
  const root = globalThis as unknown as Record<string, unknown>
  const value = root[DSH_COMPANION_BOOT_GLOBAL]
  try {
    if (DSH_COMPANION_BOOT_GLOBAL in root && !delete root[DSH_COMPANION_BOOT_GLOBAL]) root[DSH_COMPANION_BOOT_GLOBAL] = undefined
  } catch {
    try { root[DSH_COMPANION_BOOT_GLOBAL] = undefined } catch { /* a locked global cannot be cleared */ }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  return {
    ...(typeof record.port === 'number' ? { port: record.port } : {}),
    ...(typeof record.rendererToken === 'string' ? { rendererToken: record.rendererToken } : {}),
    ...(typeof record.rendererTokenFallback === 'string' ? { rendererTokenFallback: record.rendererTokenFallback } : {}),
    ...(typeof record.bootTicket === 'string' ? { bootTicket: record.bootTicket } : {}),
    ...(typeof record.bootId === 'string' ? { bootId: record.bootId } : {}),
  }
}

/**
 * One field of the Config object DSH hands to the Client `apply`. From DSH 0.4 that object is
 * client-modules' synced-configuration Proxy: every string property, declared or not, reads as a
 * `SyncedConfigRef` (`{ get, getSnapshot, subscribe }`), never `undefined`. A reference is read
 * through `get()`; any other shape, or a throwing getter, counts as absent.
 */
function configField(config: unknown, key: string): unknown {
  try {
    if (config === null || (typeof config !== 'object' && typeof config !== 'function')) return undefined
    const value: unknown = (config as Record<string, unknown>)[key]
    if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
      return (value as { get(): unknown }).get()
    }
    return value
  } catch {
    return undefined
  }
}

/**
 * Consumes the injected bootstrap: a second call no longer finds it. Explicit
 * Config values win when they have the right type; otherwise the bootstrap
 * supplies them. The fallback key and the boot ticket travel with the key they
 * belong to, so they are taken from the Config only when it names the key.
 */
export function resolveClientConfig(config: unknown = {}): ClientConfig {
  const bootstrap = takeClientBootstrap()
  const number = (key: string): number | undefined => {
    const value = configField(config, key)
    return typeof value === 'number' ? value : undefined
  }
  const string = (key: string): string | undefined => {
    const value = configField(config, key)
    return typeof value === 'string' ? value : undefined
  }
  const explicitToken = string('rendererToken')
  const port = number('port') ?? bootstrap.port
  const rendererToken = explicitToken ?? bootstrap.rendererToken
  const rendererTokenFallback = explicitToken === undefined ? bootstrap.rendererTokenFallback : string('rendererTokenFallback')
  const bootTicket = explicitToken === undefined ? bootstrap.bootTicket : string('bootTicket')
  const bootId = string('bootId') ?? bootstrap.bootId
  const timeoutMs = number('timeoutMs')
  const pollIntervalMs = number('pollIntervalMs')
  return {
    ...(port === undefined ? {} : { port }),
    ...(rendererToken === undefined ? {} : { rendererToken }),
    ...(rendererTokenFallback === undefined ? {} : { rendererTokenFallback }),
    ...(bootTicket === undefined ? {} : { bootTicket }),
    ...(bootId === undefined ? {} : { bootId }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
  }
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function base64Url(bytes: Uint8Array): string {
  let text = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!
    const b = bytes[index + 1]
    const c = bytes[index + 2]
    text += BASE64URL_ALPHABET[a >> 2]! + BASE64URL_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!
    if (b !== undefined) text += BASE64URL_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!
    if (c !== undefined) text += BASE64URL_ALPHABET[c & 63]!
  }
  return text
}

function randomNonce(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return base64Url(bytes)
}

/** HMAC-SHA256 through WebCrypto; the key is the ASCII text of a base64url pairing key. */
async function pairingMac(key: string, fields: readonly string[]): Promise<string> {
  const encoder = new TextEncoder()
  const imported = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return base64Url(new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(fields.join('\n')))))
}

function sameText(left: string, right: unknown): boolean {
  if (typeof right !== 'string' || left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  return difference === 0
}

/**
 * The authenticated channel of one connection. After the handshake every
 * message travels as {"v":1,"n":sequence,"mac":...,"body":"<JSON text>"}. The
 * keys come from the pairing key and both nonces, so a program that merely
 * passed the handshake along cannot make, change, replay or reorder a frame.
 */
interface FrameChannel {
  seal(message: unknown): Promise<string>
  /** The message of a valid, in-order frame; null means the connection must be dropped. */
  open(text: string): Promise<Record<string, unknown> | null>
}

async function openFrameChannel(pairingKey: string, rendererId: string, clientNonce: string, serverNonce: string): Promise<FrameChannel> {
  const encoder = new TextEncoder()
  const importKey = (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sign = async (key: CryptoKey, text: string) => new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(text)))
  const sessionKey = await importKey(await sign(await importKey(encoder.encode(pairingKey)),
    ['renderer session v1', rendererId, clientNonce, serverNonce].join('\n')))
  const outboundKey = await importKey(await sign(sessionKey, 'renderer renderer-to-host v1'))
  const inboundKey = await importKey(await sign(sessionKey, 'renderer host-to-renderer v1'))
  let sent = 0
  let received = 0
  return {
    async seal(message) {
      sent += 1
      const sequence = sent
      const body = JSON.stringify(message)
      const mac = base64Url(await sign(outboundKey, ['renderer frame v1', 'renderer-to-host', String(sequence), body].join('\n')))
      return JSON.stringify({ v: 1, n: sequence, mac, body })
    },
    async open(text) {
      let frame: unknown
      try { frame = JSON.parse(text) } catch { return null }
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return null
      const { v, n, mac, body } = frame as Record<string, unknown>
      if (v !== 1 || typeof n !== 'number' || n !== received + 1 || typeof body !== 'string') return null
      const expected = base64Url(await sign(inboundKey, ['renderer frame v1', 'host-to-renderer', String(n), body].join('\n')))
      if (!sameText(expected, mac)) return null
      received = n
      try {
        const message: unknown = JSON.parse(body)
        return message !== null && typeof message === 'object' && !Array.isArray(message)
          ? message as Record<string, unknown> : null
      } catch {
        return null
      }
    },
  }
}

export type DshCompanionClientContext = Context & {
  readonly uiWorkspace: UiWorkspaceService
  readonly uiSession: UiSessionService
  readonly sessions: ISessions
  readonly workspaces: IWorkspaces
  provide(name: typeof CLIENT_EXECUTOR_SERVICE, value: ExactSessionExecutor): void
}

interface BindingState {
  binding: UiSessionBinding | null
  actualActiveSessionId: string | null
  exact: boolean
}

interface InputState {
  readonly draft: string
  readonly phase: string
}

function boundedInteger(name: string, value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return resolved
}

function validToken(token: unknown): token is string {
  return typeof token === 'string' && token.length >= 43 && token.length <= 256 && /^[A-Za-z0-9_-]+$/u.test(token)
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function readBinding(uiSession: UiSessionService, requestedSessionId: string): BindingState {
  let candidate: UiSessionBinding | null | undefined
  try {
    candidate = uiSession.adapter.current.getSnapshot()
  } catch {
    return { binding: null, actualActiveSessionId: null, exact: false }
  }
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return { binding: null, actualActiveSessionId: null, exact: false }
  }
  const key = typeof candidate.key === 'string' ? candidate.key : null
  const propsSessionId = typeof candidate.props?.sessionId === 'string' ? candidate.props.sessionId : null
  const actualActiveSessionId = propsSessionId ?? key
  const inputActions = candidate.props?.inputActions
  const input = candidate.hooks?.input
  const validActions = inputActions !== null && typeof inputActions === 'object' &&
    typeof inputActions.setDraft === 'function' && typeof inputActions.submit === 'function'
  const validInput = input !== null && typeof input === 'object' && typeof input.getSnapshot === 'function'
  return {
    binding: key !== null && propsSessionId !== null && validActions && validInput ? candidate : null,
    actualActiveSessionId,
    exact: key === requestedSessionId && propsSessionId === requestedSessionId && validActions && validInput,
  }
}

function readInput(binding: UiSessionBinding): InputState | null {
  try {
    const value = binding.hooks.input.getSnapshot()
    if (value === null || typeof value !== 'object' || typeof value.draft !== 'string' || typeof value.phase !== 'string') return null
    return { draft: value.draft, phase: value.phase }
  } catch {
    return null
  }
}

function rejected(state: BindingState, code: string, message: string): CommandExecutionResult {
  return { status: 'rejected', actualActiveSessionId: state.actualActiveSessionId, code, message }
}

function submitOutcomeUnknown(): CommandExecutionResult {
  return { status: 'unavailable', actualActiveSessionId: null, code: 'SUBMIT_OUTCOME_UNKNOWN',
    message: 'DSH composer changed in a way this companion cannot classify; check Desktop' }
}

/** Composer phases of the DSH input state machine (unchanged from 0.2.2 to 0.4.0-rc.1).
 * Any other value means the runtime moved on and the composer must not be driven blind. */
export const KNOWN_COMPOSER_PHASES: ReadonlySet<string> = new Set(['plain', 'claimed', 'sending', 'adjudicating', 'submitting'])

/** Same rule as the Watch catalog projection: listed, top-level, not archived. */
export function catalogLookup(
  list: { readonly phase: string; readonly ids: readonly string[]; readonly byId: Readonly<Record<string, { readonly origin?: string } | undefined>> },
  workspaces: { readonly phase: string; readonly state?: string; readonly archivedSessionIds: readonly string[] },
  sessionId: string,
): 'listed' | 'unlisted' | 'pending' {
  if (list.phase !== 'ready' || workspaces.phase !== 'ready' || workspaces.state === 'error') return 'pending'
  const row = list.byId[sessionId]
  return list.ids.includes(sessionId) && row !== undefined && row.origin !== 'subagent' &&
    !workspaces.archivedSessionIds.includes(sessionId) ? 'listed' : 'unlisted'
}

export function startsSlashCommand(text: string): boolean {
  return text.trimStart().startsWith('/')
}

export type CapabilityState = 'ok' | 'missing' | 'unobserved'
export interface RuntimeCapabilities {
  readonly composer: CapabilityState
  readonly approvals: CapabilityState
  readonly questions: CapabilityState
  readonly markRead: CapabilityState
}

/**
 * From DSH 0.4 the "finished, not yet looked at" mark is a Host reading record
 * shared by every Client, and `ctx.uiSession.sessionStatus.mark(sessionId, unread)`
 * is its public action (package @deepseek-ai/dsh-client-ui-session-status, the same
 * call as the row menu's Mark as read). The 0.2.2 private `completionUnread` Set and
 * `publishStatus()` no longer exist on UiSession. The face is shape-guarded and never
 * throws: any other shape means this Desktop build moved the action, nothing is sent.
 */
interface SessionReadingFace {
  getSnapshot(): ReadonlyMap<string, { readonly completionUnread?: unknown } | undefined>
  mark(sessionId: string, unread: boolean): Promise<void>
  readonly readingReady: { getSnapshot(): unknown }
}

function readingFace(uiSession: unknown): SessionReadingFace | null {
  try {
    if (uiSession === null || (typeof uiSession !== 'object' && typeof uiSession !== 'function')) return null
    const status = (uiSession as { sessionStatus?: unknown }).sessionStatus
    if (status === null || (typeof status !== 'object' && typeof status !== 'function')) return null
    const face = status as Partial<SessionReadingFace>
    const ready = face.readingReady
    return typeof face.mark === 'function' && typeof face.getSnapshot === 'function' &&
      ready !== null && typeof ready === 'object' && typeof ready.getSnapshot === 'function'
      ? face as SessionReadingFace : null
  } catch {
    return null
  }
}

/** 'ok' once the Host reading baseline arrived; 'unobserved' before it (or for a LiveShare viewer). */
export function markReadCapability(uiSession: unknown): CapabilityState {
  const face = readingFace(uiSession)
  if (!face) return 'missing'
  try { return face.readingReady.getSnapshot() === true ? 'ok' : 'unobserved' } catch { return 'missing' }
}

/** 'cleared', 'already' (was not unread), 'unsupported' (unknown Desktop shape; nothing
 * sent) or 'failed' (Desktop refused or reading is not synchronized; outcome unchanged). */
export async function markCompletionRead(uiSession: unknown, sessionId: string):
    Promise<'cleared' | 'already' | 'unsupported' | 'failed'> {
  const face = readingFace(uiSession)
  if (!face) return 'unsupported'
  let unread: unknown
  try { unread = face.getSnapshot().get(sessionId)?.completionUnread } catch { return 'unsupported' }
  if (unread === undefined || unread === false) return 'already'
  if (unread !== true) return 'unsupported'
  try {
    await face.mark(sessionId, false)
  } catch {
    return 'failed'
  }
  return 'cleared'
}

/**
 * The renderer's answer to `read.request`: like a question or an approval, only
 * a Session the Watch catalog lists (top-level, not archived) is touched; any
 * other id is refused before Desktop's reading state is consulted.
 */
export async function markListedCompletionRead(
  lookup: (sessionId: string) => 'listed' | 'unlisted' | 'pending',
  uiSession: unknown, sessionId: string, commandId: string,
): Promise<MarkReadRpcResult> {
  let listing: 'listed' | 'unlisted' | 'pending'
  try { listing = lookup(sessionId) } catch { listing = 'pending' }
  if (listing === 'unlisted') {
    return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'rejected',
      error: { code: 'SESSION_NOT_LISTED', message: 'SESSION_NOT_LISTED' } }
  }
  if (listing !== 'listed') {
    return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'unavailable',
      error: { code: 'CATALOG_NOT_READY', message: 'CATALOG_NOT_READY' } }
  }
  const outcome = await markCompletionRead(uiSession, sessionId)
  return outcome === 'unsupported'
    ? { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'unsupported',
        error: { code: 'MARK_READ_UNSUPPORTED', message: 'MARK_READ_UNSUPPORTED' } }
    : outcome === 'failed'
      ? { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'unavailable',
          error: { code: 'MARK_READ_FAILED', message: 'MARK_READ_FAILED' } }
      : { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', commandId, cleared: outcome === 'cleared' }
}

/** Shared by the executor (to refuse) and the snapshot (to report). */
export function composerCapability(uiSession: UiSessionService): CapabilityState {
  let candidate: unknown
  try { candidate = uiSession.adapter.current.getSnapshot() } catch { return 'missing' }
  if (candidate === null || candidate === undefined) return 'unobserved'
  if (typeof candidate !== 'object') return 'missing'
  const binding = candidate as Partial<UiSessionBinding>
  // With no main-view Session (startup, or a binding not ready yet) DSH publishes
  // an "absent" object whose key is undefined. That is no Session, not a defect.
  if (binding.key === undefined) return 'unobserved'
  const actions = binding.props?.inputActions
  const input = binding.hooks?.input
  if (typeof binding.key !== 'string' || typeof binding.props?.sessionId !== 'string' ||
      binding.key !== binding.props.sessionId || actions === null || typeof actions !== 'object' ||
      typeof actions.setDraft !== 'function' || typeof actions.submit !== 'function' ||
      input === null || typeof input !== 'object' || typeof input.getSnapshot !== 'function') return 'missing'
  const state = readInput(binding as UiSessionBinding)
  return state !== null && KNOWN_COMPOSER_PHASES.has(state.phase) ? 'ok' : 'missing'
}

/** Own public fields of the pending approval value (0.2.2-rc.5 through 0.4.0-rc.1;
 * `answerable` and `answer` live on its prototype). An unknown field could carry
 * decision-relevant meaning the Watch cannot show, so it is not answerable. */
const KNOWN_APPROVAL_KEYS: ReadonlySet<string> = new Set(['sessionId', 'kind', 'key', 'toolName', 'callId',
  'reason', 'displayReason', 'result', 'answerable', 'answer'])

export function approvalShapeKnown(pending: unknown): boolean {
  if (pending === null || typeof pending !== 'object') return false
  const value = pending as Record<string, unknown>
  return Object.keys(value).every(key => KNOWN_APPROVAL_KEYS.has(key)) && value.kind === 'approval' &&
    typeof value.answerable === 'boolean' && typeof value.answer === 'function'
}

export function approvalCapability(statuses: ReadonlyMap<unknown, { readonly pendingInteraction?: unknown }>): CapabilityState {
  let observed = false
  for (const status of statuses.values()) {
    const pending = status?.pendingInteraction as { kind?: unknown } | undefined
    if (!pending || pending.kind !== 'approval') continue
    if (!approvalShapeKnown(pending)) return 'missing'
    observed = true
  }
  return observed ? 'ok' : 'unobserved'
}

/** Own public fields of the shipped PendingQuestion (0.2.2-rc.5 through 0.4.0-rc.1;
 * methods live on its prototype, private state in #fields). An unknown own field
 * could change what an answer means, so such a card stays in Desktop. */
const KNOWN_QUESTION_KEYS: ReadonlySet<string> = new Set(['kind', 'key', 'sessionId', 'questions', 'callId',
  'review', 'dismissal', 'subscribe', 'snapshot', 'getSnapshot'])

export function questionShapeKnown(pending: unknown): boolean {
  if (pending === null || typeof pending !== 'object') return false
  const value = pending as Record<string, unknown>
  return Object.keys(value).every(key => KNOWN_QUESTION_KEYS.has(key)) &&
    (value.kind === 'question' || value.kind === 'plan-review') && typeof value.key === 'string' &&
    typeof value.sessionId === 'string' && Array.isArray(value.questions) &&
    typeof value.answer === 'function' && typeof value.snapshot === 'function'
}

export function questionCapability(statuses: ReadonlyMap<unknown, { readonly pendingInteraction?: unknown }>): CapabilityState {
  let observed = false
  for (const status of statuses.values()) {
    const pending = status?.pendingInteraction as { kind?: unknown } | undefined
    if (!pending || (pending.kind !== 'question' && pending.kind !== 'plan-review')) continue
    if (!questionShapeKnown(pending)) return 'missing'
    observed = true
  }
  return observed ? 'ok' : 'unobserved'
}

export class DshClientExactSessionExecutor implements ExactSessionExecutor {
  readonly name = 'dsh-client-exact-session-executor'
  readonly exactSessionGuard = true as const
  readonly #timeoutMs: number
  readonly #pollIntervalMs: number
  #tail: Promise<void> = Promise.resolve()

  constructor(private readonly services: ClientExecutorServices, options: ClientExecutorOptions = {}) {
    this.#timeoutMs = boundedInteger('timeoutMs', options.timeoutMs, DEFAULT_TIMEOUT_MS, 10, 10_000)
    this.#pollIntervalMs = boundedInteger('pollIntervalMs', options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 1, 250)
    if (this.#pollIntervalMs > this.#timeoutMs) throw new Error('pollIntervalMs must not exceed timeoutMs')
  }

  executeExact(command: CompanionCommand, signal?: AbortSignal): Promise<CommandExecutionResult> {
    const execution = this.#tail.then(() => this.#execute(command, signal), () => this.#execute(command, signal))
    this.#tail = execution.then(() => undefined, () => undefined)
    return execution
  }

  async #execute(command: CompanionCommand, signal?: AbortSignal): Promise<CommandExecutionResult> {
    const expiresAt = Date.parse(command.expiresAt)
    const deadline = Math.min(Date.now() + this.#timeoutMs, expiresAt)
    let state = readBinding(this.services.uiSession, command.sessionId)
    if (!Number.isFinite(expiresAt) || deadline <= Date.now() || signal?.aborted) {
      return rejected(state, signal?.aborted ? 'COMMAND_CANCELLED' : 'COMMAND_EXPIRED',
                      signal?.aborted ? 'DSH command was cancelled' : 'DSH command expired before execution')
    }

    if (composerCapability(this.services.uiSession) === 'missing') {
      return rejected(state, 'RUNTIME_CAPABILITY_MISSING', 'DSH session view does not expose a composer this companion understands')
    }

    if (!state.exact) {
      let listing: 'listed' | 'unlisted' | 'pending' = 'listed'
      try { listing = this.services.catalog?.lookup(command.sessionId) ?? 'listed' } catch { listing = 'pending' }
      if (listing === 'unlisted') return rejected(state, 'SESSION_NOT_LISTED', 'requested DSH session is not in the current Watch task catalog')
      if (listing !== 'listed') {
        return { status: 'unavailable', actualActiveSessionId: state.actualActiveSessionId, code: 'CATALOG_NOT_READY',
          message: 'DSH task catalog is not ready yet' }
      }
      try {
        await this.#withinDeadline(() => this.services.uiWorkspace.openSession(command.sessionId), deadline, signal)
      } catch {
        return {
          status: 'unavailable',
          actualActiveSessionId: readBinding(this.services.uiSession, command.sessionId).actualActiveSessionId,
          code: signal?.aborted ? 'COMMAND_CANCELLED' : 'SESSION_OPEN_FAILED',
          message: signal?.aborted ? 'DSH command was cancelled' : 'DSH did not complete exact session navigation within the bounded timeout',
        }
      }
      state = readBinding(this.services.uiSession, command.sessionId)
      while (!state.exact && Date.now() < deadline && !signal?.aborted) {
        await delay(Math.min(this.#pollIntervalMs, Math.max(1, deadline - Date.now())))
        state = readBinding(this.services.uiSession, command.sessionId)
      }
    }
    if (!state.exact) return rejected(state, signal?.aborted ? 'COMMAND_CANCELLED' : 'SESSION_TIMEOUT', 'requested DSH session did not become the exact active binding')

    const before = readBinding(this.services.uiSession, command.sessionId)
    if (!before.exact || before.binding === null) return rejected(before, 'SESSION_MISMATCH', 'active DSH session changed before the operation')
    if (Date.now() >= expiresAt || signal?.aborted) return rejected(before, signal?.aborted ? 'COMMAND_CANCELLED' : 'COMMAND_EXPIRED', 'DSH command expired or was cancelled before the operation')
    try {
      // The scope belongs to this exact Controller generation, never the root or another app.
      // Some official Desktop layouts expose the exact session-scoped actions
      // while their optional DOM focus handle is unavailable, and some releases
      // do not publish conversation.input on the binding context at all. Draft/submit use
      // those scoped actions directly, so DOM focus is only a best-effort visual
      // affordance and must not invalidate an otherwise exact binding.
      before.binding.ctx.conversation.input.for(before.binding.ctx).focus()
    } catch {
      // Exact binding identity is re-read below before any operation.
    }
    const focused = readBinding(this.services.uiSession, command.sessionId)
    if (!focused.exact || focused.binding !== before.binding) return rejected(focused, 'SESSION_MISMATCH', 'active Harness session changed while focusing the composer')
    if (Date.now() >= deadline || signal?.aborted) return rejected(focused, 'COMMAND_EXPIRED', 'Harness command expired or was cancelled while focusing')
    if (command.operation === 'focus') return { status: 'applied', actualActiveSessionId: command.sessionId }

    const inputBefore = readInput(before.binding)
    if (inputBefore === null || !KNOWN_COMPOSER_PHASES.has(inputBefore.phase)) {
      return rejected(before, 'RUNTIME_CAPABILITY_MISSING', 'DSH composer state is not one this companion understands')
    }
    // Submit only from a plain message: 'claimed' is the slash-command mode, and the
    // Watch must never trigger commands, including ones a future DSH adds.
    const allowedPhase = command.operation === 'submit' ? inputBefore.phase === 'plain'
      : inputBefore.phase === 'plain' || inputBefore.phase === 'claimed'
    if (!allowedPhase) return rejected(before, 'COMPOSER_BUSY', 'DSH composer is not in a mutable phase')
    if (command.operation === 'draft' && startsSlashCommand(command.text ?? '')) {
      return rejected(before, 'SLASH_COMMAND_NOT_ALLOWED', 'drafts that start a DSH slash command are refused')
    }
    if (command.operation === 'submit') {
      if (inputBefore.draft.trim().length === 0) return rejected(before, 'SUBMIT_EMPTY_DRAFT', 'DSH composer has no draft to submit')
      if (startsSlashCommand(inputBefore.draft)) {
        return rejected(before, 'SLASH_COMMAND_NOT_ALLOWED', 'the composer holds a DSH slash command; submit it in Desktop')
      }
    }

    try {
      if (command.operation === 'draft') before.binding.props.inputActions.setDraft(command.text ?? '')
      else if (command.operation === 'clear') before.binding.props.inputActions.setDraft('')
      else before.binding.props.inputActions.submit()
    } catch {
      return { status: 'unavailable', actualActiveSessionId: command.sessionId, code: 'COMPOSER_OPERATION_FAILED', message: 'DSH composer operation failed' }
    }

    let after = readBinding(this.services.uiSession, command.sessionId)
    // Once submit() ran the prompt may have left; never report that as a definite 4xx.
    if (!after.exact || after.binding !== before.binding) {
      return command.operation === 'submit' ? submitOutcomeUnknown()
        : rejected(after, 'POST_SESSION_MISMATCH', 'active DSH session generation changed after the operation')
    }
    let inputAfter = readInput(after.binding)
    const expectedDraft = command.operation === 'draft' ? (command.text ?? '') : ''
    if ((command.operation === 'draft' || command.operation === 'clear') && inputAfter?.draft !== expectedDraft) {
      return rejected(after, 'DRAFT_NOT_CONFIRMED', 'DSH composer did not confirm the requested draft')
    }
    if (command.operation === 'submit') {
      // 0.2.1 cleared the draft synchronously. From 0.2.2 the composer freezes the
      // draft in phase 'sending' until the Host admits the prompt, then clears it; a
      // Host refusal returns to a mutable phase with the draft intact. Success is only
      // an emptied composer; anything this companion cannot classify is reported as an
      // unknown outcome (503), which the Bridge replays with the same command ID.
      const mutable = (phase: string): boolean => phase === 'plain' || phase === 'claimed'
      let sawInFlight = false
      while (inputAfter !== null && inputAfter.draft === inputBefore.draft &&
             (!mutable(inputAfter.phase) || !sawInFlight) && Date.now() < deadline && !signal?.aborted) {
        if (!mutable(inputAfter.phase)) sawInFlight = true
        await delay(Math.min(this.#pollIntervalMs, Math.max(1, deadline - Date.now())))
        after = readBinding(this.services.uiSession, command.sessionId)
        if (!after.exact || after.binding !== before.binding) return submitOutcomeUnknown()
        inputAfter = readInput(after.binding)
      }
      if (signal?.aborted) return submitOutcomeUnknown()
      if (inputAfter === null) return submitOutcomeUnknown()
      if (inputAfter.draft === '') return { status: 'applied', actualActiveSessionId: command.sessionId }
      if (inputAfter.draft !== inputBefore.draft) return submitOutcomeUnknown()
      if (mutable(inputAfter.phase)) {
        return sawInFlight
          ? rejected(after, 'SUBMIT_REJECTED_BY_HOST', 'DSH Host refused the prompt; the draft is still in the composer')
          : rejected(after, 'SUBMIT_NOT_CONFIRMED', 'DSH composer did not confirm submission of the active draft')
      }
      // Still 'sending' at the deadline: the prompt may yet be admitted, and reporting
      // failure would invite a duplicate send. Any other phase is unclassified.
      return inputAfter.phase === 'sending'
        ? { status: 'applied', actualActiveSessionId: command.sessionId }
        : submitOutcomeUnknown()
    }
    return { status: 'applied', actualActiveSessionId: command.sessionId }
  }

  async #withinDeadline<T>(operation: () => T | Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
    const remaining = deadline - Date.now()
    if (remaining <= 0 || signal?.aborted) throw new Error('operation timed out or was cancelled')
    const result = operation()
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([
        Promise.resolve(result),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('operation timed out')), remaining)
          if (signal) {
            onAbort = () => reject(new Error('operation cancelled'))
            signal.addEventListener('abort', onAbort, { once: true })
          }
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
}

export function createClientExactSessionExecutor(services: ClientExecutorServices, options?: ClientExecutorOptions): ExactSessionExecutor {
  return new DshClientExactSessionExecutor(services, options)
}

function validCommand(value: unknown): value is CompanionCommand {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const command = value as Record<string, unknown>
  return command.protocolVersion === PROTOCOL_VERSION && typeof command.commandId === 'string' &&
    typeof command.expiresAt === 'string' && typeof command.sessionId === 'string' &&
    (command.operation === 'focus' || command.operation === 'draft' || command.operation === 'clear' || command.operation === 'submit') &&
    (command.operation === 'draft' ? typeof command.text === 'string' : command.text === undefined)
}

/** Structural face of shipped ui-approval, verified on 0.4.0-rc.1; approvalShapeKnown
 * refuses values with unknown own fields on later releases. The Desktop
 * archive omits its declared .d.ts files; do not import its private class or
 * intercept/re-register the approval/request waterfall. */
interface OfficialPendingApproval {
  readonly kind: 'approval'
  readonly key: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: unknown
  readonly answerable: boolean
  answer(outcome: 'allowed-once' | 'rejected'): Promise<void>
}

export interface ApprovalClientServices {
  readonly sessions: Pick<ISessions, 'list' | 'binding'>
  readonly workspaces: Pick<IWorkspaces, 'list'>
  readonly uiSession: Pick<InstalledUiSession, 'sessionStatus'>
}

interface ApprovalTicket {
  readonly observation: PendingApprovalObservation
  readonly pending: OfficialPendingApproval
  readonly binding: SessionBinding
  readonly answer: OfficialPendingApproval['answer']
  consumed: boolean
}

function approvalFailure(sessionId: string, code: string, status: ApprovalRpcResult['status'] = 'rejected'): ApprovalRpcResult {
  return { protocolVersion: PROTOCOL_VERSION, sessionId, status, error: { code, message: code } }
}

function boundedApprovalJson(value: unknown): boolean {
  const pending = [{ value, depth: 0 }]
  const seen = new Set<object>()
  let budget = 12_000
  let nodes = 0
  while (pending.length) {
    const item = pending.pop()!
    if (++nodes > 2_048 || item.depth > 16) return false
    const current = item.value
    if (current === null || typeof current === 'boolean') continue
    if (typeof current === 'string') { budget -= current.length; if (budget < 0) return false; continue }
    if (typeof current === 'number') { if (!Number.isFinite(current)) return false; continue }
    if (typeof current !== 'object' || seen.has(current)) return false
    seen.add(current)
    if (!Array.isArray(current) && Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null) return false
    const keys = Object.keys(current)
    if (keys.length > 128) return false
    for (const key of keys) {
      budget -= key.length
      if (budget < 0) return false
      pending.push({ value: (current as Record<string, unknown>)[key], depth: item.depth + 1 })
    }
  }
  return true
}

/** Only observes already-retained public sources. Never opens, focuses, retains,
 * reads history over the network, or changes a permission policy. */
export class DshPendingApprovalExecutor {
  readonly #tickets = new Map<string, ApprovalTicket>()
  readonly #attempted = new WeakSet<object>()
  #connected = true
  constructor(private readonly services: ApprovalClientServices,
    private readonly rendererId: string, private readonly generation: number) {}

  disconnect(): void { this.#connected = false; this.#tickets.clear() }

  #read(sessionId: string): { pending: OfficialPendingApproval; binding: SessionBinding; context: string } | null {
    if (!this.#connected) return null
    const list = this.services.sessions.list.getSnapshot()
    const workspaces = this.services.workspaces.list.getSnapshot()
    const row = list.byId[sessionId as SessionId]
    if (list.phase !== 'ready' || workspaces.phase !== 'ready' || workspaces.state === 'error' ||
        // Only ordinary top-level Sessions are answerable; an origin added by a later
        // DSH is unknown here and stays in Desktop.
        !list.ids.includes(sessionId as SessionId) || !row || row.id !== sessionId || row.origin !== undefined ||
        workspaces.archivedSessionIds.includes(sessionId as SessionId) || typeof row.cwd !== 'string' ||
        typeof row.displayTitle !== 'string') return null
    const binding = this.services.sessions.binding(sessionId as SessionId)
    if (!binding || binding.sessionId !== sessionId) return null
    const candidate = this.services.uiSession.sessionStatus.getSnapshot().get(sessionId as SessionId)?.pendingInteraction
    if (!candidate || candidate.kind !== 'approval' || candidate.sessionId !== sessionId) return null
    if (!approvalShapeKnown(candidate)) return null
    const pending = candidate as unknown as OfficialPendingApproval
    if (!pending.answerable || typeof pending.answer !== 'function' || typeof pending.key !== 'string' ||
        pending.key.length > 128 || !/^[A-Za-z0-9._:-]+$/u.test(pending.key) ||
        typeof pending.toolName !== 'string' || typeof pending.callId !== 'string' ||
        (pending.reason !== undefined && typeof pending.reason !== 'string')) return null
    const entries = binding.eventSource.getSnapshot().entries
    if (entries.length > 20_000) return null
    let turn: number | undefined
    let call: { seq: number; data: { turn: number; step: number; callId: string; name: string; arguments: string } } | undefined
    for (const entry of entries) {
      if (entry.type !== 'event') continue
      const event = entry.event
      if (event.type === 'turn/start') { turn = event.data.turn; call = undefined }
      else if (event.type === 'turn/end') { turn = undefined; call = undefined }
      else if (event.type === 'tool/call' && event.data.callId === pending.callId) {
        if (call) return null // Ambiguous duplicate call identity is never answerable here.
        call = event
      } else if (event.type === 'tool/result' && event.data.message.toolCallId === pending.callId) return null
    }
    if (!call || turn === undefined || call.data.turn !== turn || call.data.name !== pending.toolName ||
        typeof call.data.arguments !== 'string' || !Number.isSafeInteger(call.seq) ||
        !Number.isSafeInteger(turn) || !Number.isSafeInteger(call.data.step)) return null
    // Include all original fields; an oversized/non-JSON context is unavailable,
    // never silently truncated into a different approval decision.
    const contextData = { applicationId: 'deepseek-harness-desktop', providerId: 'dsh',
      sessionId, title: row.displayTitle, cwd: row.cwd, requestId: pending.key,
      toolName: pending.toolName, callId: pending.callId, reason: pending.reason ?? null,
      displayReason: pending.displayReason ?? null, turn, step: call.data.step,
      callSeq: call.seq, arguments: call.data.arguments }
    if (!boundedApprovalJson(contextData)) return null
    const context = JSON.stringify(contextData)
    if (context.length > 12_000) return null
    return { pending, binding, context }
  }

  observe(sessionId: string): ApprovalRpcResult {
    try {
      if (!this.#connected) return approvalFailure(sessionId, 'RENDERER_DISCONNECTED', 'unavailable')
      for (const [id, ticket] of this.#tickets) {
        if (Date.parse(ticket.observation.expiresAt) <= Date.now()) this.#tickets.delete(id)
      }
      const current = this.#read(sessionId)
      if (!current) {
        const list = this.services.sessions.list.getSnapshot()
        const workspaces = this.services.workspaces.list.getSnapshot()
        if (list.phase === 'ready' && list.ids.includes(sessionId as SessionId) &&
            workspaces.phase === 'ready' && workspaces.state !== 'error' &&
            !workspaces.archivedSessionIds.includes(sessionId as SessionId) &&
            !this.services.uiSession.sessionStatus.getSnapshot().get(sessionId as SessionId)?.pendingInteraction) {
          return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', approvals: [] }
        }
        return approvalFailure(sessionId, 'APPROVAL_CONTEXT_UNAVAILABLE', 'unavailable')
      }
      if (this.#attempted.has(current.pending)) return approvalFailure(sessionId, 'APPROVAL_ALREADY_RESPONDED')
      for (const ticket of this.#tickets.values()) {
        if (ticket.observation.sessionId === sessionId && (ticket.pending !== current.pending ||
            ticket.binding !== current.binding || ticket.observation.context !== current.context)) ticket.consumed = true
      }
      for (const ticket of this.#tickets.values()) {
        if (ticket.pending === current.pending && ticket.binding === current.binding &&
            ticket.observation.context === current.context && !ticket.consumed) {
          return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', approvals: [ticket.observation] }
        }
      }
      if (this.#tickets.size >= 32) return approvalFailure(sessionId, 'APPROVAL_CAPACITY', 'unavailable')
      const observation: PendingApprovalObservation = { observationId: crypto.randomUUID(),
        requestId: current.pending.key, sessionId, rendererId: this.rendererId, generation: this.generation,
        expiresAt: new Date(Date.now() + 30_000).toISOString(), context: current.context }
      // Account for UTF-8 and the nested JSON escape cost, not just character
      // count. Leave room for the response command in the 16-KiB default body.
      if (new TextEncoder().encode(JSON.stringify(observation)).length > 12_000) {
        return approvalFailure(sessionId, 'APPROVAL_CONTEXT_TOO_LARGE', 'unavailable')
      }
      this.#tickets.set(observation.observationId, { observation, pending: current.pending,
        binding: current.binding, answer: current.pending.answer, consumed: false })
      return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', approvals: [observation] }
    } catch { return approvalFailure(sessionId, 'APPROVAL_CONTEXT_UNAVAILABLE', 'unavailable') }
  }

  async respond(command: ApprovalResponseCommand, signal?: AbortSignal): Promise<ApprovalRpcResult> {
    const sessionId = command.sessionId
    if (!this.#connected || signal?.aborted) return approvalFailure(sessionId, 'RENDERER_DISCONNECTED', 'unavailable')
    const ticket = this.#tickets.get(command.observationId)
    if (!ticket || ticket.consumed || this.#attempted.has(ticket.pending)) return approvalFailure(sessionId, 'APPROVAL_STALE_OR_RESPONDED')
    const observed = ticket.observation
    if (command.protocolVersion !== PROTOCOL_VERSION || (command.decision !== 'allow' && command.decision !== 'deny') ||
        typeof command.commandId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(command.commandId) ||
        command.rendererId !== this.rendererId || command.generation !== this.generation ||
        command.sessionId !== observed.sessionId || command.requestId !== observed.requestId ||
        command.expiresAt !== observed.expiresAt || command.context !== observed.context ||
        Date.parse(observed.expiresAt) <= Date.now()) return approvalFailure(sessionId, 'APPROVAL_IDENTITY_MISMATCH')
    try {
      const current = this.#read(sessionId)
      if (!current || current.pending !== ticket.pending || current.binding !== ticket.binding ||
          current.context !== observed.context || current.pending.answer !== ticket.answer) {
        ticket.consumed = true
        return approvalFailure(sessionId, 'APPROVAL_REPLACED_OR_CHANGED')
      }
      // Consume synchronously BEFORE calling the exact one-shot public action.
      // Lost acknowledgements and failures never authorize another attempt.
      ticket.consumed = true
      this.#attempted.add(ticket.pending)
      await ticket.pending.answer(command.decision === 'allow' ? 'allowed-once' : 'rejected')
      if (!this.#connected || signal?.aborted) return approvalFailure(sessionId, 'APPROVAL_ACK_UNAVAILABLE', 'unavailable')
      return { protocolVersion: PROTOCOL_VERSION, sessionId, commandId: command.commandId, status: 'ok' }
    } catch { return approvalFailure(sessionId, 'APPROVAL_RESPONSE_UNCONFIRMED', 'unavailable') }
  }
}

/** Structural face of the shipped PendingQuestion (dsh-client-ui-user-questions,
 * verified on 0.4.0-rc.1). questionShapeKnown refuses unknown own fields. Never
 * imports the class, never dismisses, reveals or edits the card. */
interface OfficialQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly intent?: unknown
}

interface OfficialPendingQuestion {
  readonly kind: 'question' | 'plan-review'
  readonly key: string
  readonly sessionId: string
  readonly questions: readonly OfficialQuestionItem[]
  readonly callId?: string
  readonly review?: unknown
  snapshot(): unknown
  answer(batch: { answers: { id: string; selected: string[] }[] }): Promise<void>
}

interface QuestionTicket {
  readonly observation: PendingQuestionObservation
  readonly pending: OfficialPendingQuestion
  readonly binding: SessionBinding
  readonly answer: OfficialPendingQuestion['answer']
  consumed: boolean
}

type QuestionRead =
  | { readonly state: 'invalid' }
  | { readonly state: 'none' }
  | { readonly state: 'too-large' }
  | { readonly state: 'open'; readonly pending: OfficialPendingQuestion; readonly binding: SessionBinding
      readonly context: string; readonly questions: readonly PendingQuestionItem[]; readonly answerable: boolean }

const QUESTION_ITEM_KEYS: ReadonlySet<string> = new Set(['id', 'question', 'detail', 'header', 'options', 'multiSelect', 'intent'])
const QUESTION_OPTION_KEYS: ReadonlySet<string> = new Set(['label', 'description'])
const MAX_QUESTIONS = 8
const MAX_QUESTION_OPTIONS = 16
const MAX_LABEL_CHARS = 512
const MAX_WATCH_REQUEST_ID_CHARS = 160

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function questionFailure(sessionId: string, code: string, status: QuestionRpcResult['status'] = 'rejected'): QuestionRpcResult {
  return { protocolVersion: PROTOCOL_VERSION, sessionId, status, error: { code, message: code } }
}

/** Answers ask_user_question / plan-review cards with option labels only. Same
 * request-scoped ticket discipline as approvals; never sends free text. */
export class DshPendingQuestionExecutor {
  readonly #tickets = new Map<string, QuestionTicket>()
  readonly #attempted = new WeakSet<object>()
  #connected = true
  constructor(private readonly services: ApprovalClientServices,
    private readonly rendererId: string, private readonly generation: number) {}

  disconnect(): void { this.#connected = false; this.#tickets.clear() }

  #read(sessionId: string): QuestionRead {
    const invalid = { state: 'invalid' } as const
    if (!this.#connected) return invalid
    const list = this.services.sessions.list.getSnapshot()
    const workspaces = this.services.workspaces.list.getSnapshot()
    const row = list.byId[sessionId as SessionId]
    if (list.phase !== 'ready' || workspaces.phase !== 'ready' || workspaces.state === 'error' ||
        !list.ids.includes(sessionId as SessionId) || !row || row.id !== sessionId || row.origin !== undefined ||
        workspaces.archivedSessionIds.includes(sessionId as SessionId) || typeof row.cwd !== 'string' ||
        typeof row.displayTitle !== 'string') return invalid
    const binding = this.services.sessions.binding(sessionId as SessionId)
    if (!binding || binding.sessionId !== sessionId) return invalid
    const candidate: unknown = this.services.uiSession.sessionStatus.getSnapshot().get(sessionId as SessionId)?.pendingInteraction
    if (!plainRecord(candidate) || (candidate.kind !== 'question' && candidate.kind !== 'plan-review')) return { state: 'none' }
    if (!questionShapeKnown(candidate)) return invalid
    const pending = candidate as unknown as OfficialPendingQuestion
    // A review card replays a settled call and has no answer channel.
    if (pending.review !== undefined) return { state: 'none' }
    if (pending.sessionId !== sessionId || pending.key.length > 256 || !/^[A-Za-z0-9._:-]+$/u.test(pending.key) ||
        (pending.callId !== undefined && (typeof pending.callId !== 'string' || pending.callId.length > 256))) return invalid
    const snapshot = pending.snapshot()
    if (!plainRecord(snapshot) || typeof snapshot.closed !== 'boolean' || typeof snapshot.channel !== 'string') return invalid
    if (snapshot.closed || snapshot.channel === 'none') return { state: 'none' }
    if (snapshot.channel !== 'waterfall' && snapshot.channel !== 'rpc') return invalid
    const items = pending.questions
    if (items.length < 1 || items.length > MAX_QUESTIONS) return invalid
    const ids = new Set<string>()
    const questions: PendingQuestionItem[] = []
    const contextQuestions: unknown[] = []
    // Bridge and Watch carry request identities of at most 160 characters: a longer
    // key is still shown, but only Desktop can answer it.
    let answerable = pending.key.length <= MAX_WATCH_REQUEST_ID_CHARS
    for (const item of items as readonly unknown[]) {
      if (!plainRecord(item) || !Object.keys(item).every(key => QUESTION_ITEM_KEYS.has(key)) ||
          typeof item.id !== 'string' || item.id.length < 1 || item.id.length > 256 || ids.has(item.id) ||
          typeof item.question !== 'string' ||
          (item.header !== undefined && typeof item.header !== 'string') ||
          (item.detail !== undefined && typeof item.detail !== 'string') ||
          (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') ||
          (item.options !== undefined && (!Array.isArray(item.options) || item.options.length > 64)) ||
          (item.intent !== undefined && !plainRecord(item.intent))) return invalid
      ids.add(item.id)
      const options: { label: string; description?: string }[] = []
      for (const option of (item.options ?? []) as readonly unknown[]) {
        if (!plainRecord(option) || !Object.keys(option).every(key => QUESTION_OPTION_KEYS.has(key)) ||
            typeof option.label !== 'string' ||
            (option.description !== undefined && typeof option.description !== 'string')) return invalid
        options.push({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })
      }
      const labels = new Set(options.map(option => option.label))
      // Free text, an approval-intent permission card (which may offer a persistent
      // grant) or an intent this build does not know stays in Desktop.
      const intentKind = plainRecord(item.intent) ? item.intent.kind : undefined
      if (options.length < 1 || options.length > MAX_QUESTION_OPTIONS || labels.size !== options.length ||
          options.some(option => option.label.length < 1 || option.label.length > MAX_LABEL_CHARS) ||
          (item.intent !== undefined && intentKind !== 'plan-review')) answerable = false
      questions.push({ id: item.id, question: item.question,
        ...(item.header === undefined ? {} : { header: item.header }),
        ...(item.detail === undefined ? {} : { detail: item.detail }),
        multiSelect: item.multiSelect === true, options })
      contextQuestions.push({ id: item.id, question: item.question, header: item.header ?? null,
        detail: item.detail ?? null, multiSelect: item.multiSelect ?? null,
        options: item.options === undefined ? null : options.map(option => ({ label: option.label, description: option.description ?? null })),
        intent: item.intent ?? null })
    }
    // Everything the user would see, verbatim; an oversized context is unavailable,
    // never shortened into a different question.
    const contextData = { applicationId: 'deepseek-harness-desktop', providerId: 'dsh', sessionId,
      title: row.displayTitle, requestId: pending.key, callId: pending.callId ?? null, kind: pending.kind,
      questions: contextQuestions }
    if (!boundedApprovalJson(contextData)) return { state: 'too-large' }
    const context = JSON.stringify(contextData)
    if (context.length > 12_000) return { state: 'too-large' }
    return { state: 'open', pending, binding, context, questions, answerable }
  }

  observe(sessionId: string): QuestionRpcResult {
    try {
      if (!this.#connected) return questionFailure(sessionId, 'RENDERER_DISCONNECTED', 'unavailable')
      for (const [id, ticket] of this.#tickets) {
        if (Date.parse(ticket.observation.expiresAt) <= Date.now()) this.#tickets.delete(id)
      }
      const current = this.#read(sessionId)
      if (current.state === 'invalid') return questionFailure(sessionId, 'QUESTION_CONTEXT_UNAVAILABLE', 'unavailable')
      if (current.state === 'too-large') return questionFailure(sessionId, 'QUESTION_CONTEXT_TOO_LARGE', 'unavailable')
      if (current.state === 'none') return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', questions: [] }
      if (this.#attempted.has(current.pending)) return questionFailure(sessionId, 'QUESTION_ALREADY_RESPONDED')
      for (const ticket of this.#tickets.values()) {
        if (ticket.observation.sessionId === sessionId && (ticket.pending !== current.pending ||
            ticket.binding !== current.binding || ticket.observation.context !== current.context)) ticket.consumed = true
      }
      for (const ticket of this.#tickets.values()) {
        if (ticket.pending === current.pending && ticket.binding === current.binding &&
            ticket.observation.context === current.context && !ticket.consumed) {
          return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', questions: [ticket.observation] }
        }
      }
      if (this.#tickets.size >= 32) return questionFailure(sessionId, 'QUESTION_CAPACITY', 'unavailable')
      const observation: PendingQuestionObservation = { observationId: crypto.randomUUID(),
        requestId: current.pending.key, sessionId, rendererId: this.rendererId, generation: this.generation,
        expiresAt: new Date(Date.now() + 30_000).toISOString(), kind: current.pending.kind,
        answerable: current.answerable, questions: current.questions, context: current.context }
      // The response echoes the context and at most the labels shown here, so this
      // bound keeps the response inside the 16-KiB default request body.
      if (new TextEncoder().encode(JSON.stringify(observation)).length > 12_000) {
        return questionFailure(sessionId, 'QUESTION_CONTEXT_TOO_LARGE', 'unavailable')
      }
      this.#tickets.set(observation.observationId, { observation, pending: current.pending,
        binding: current.binding, answer: current.pending.answer, consumed: false })
      return { protocolVersion: PROTOCOL_VERSION, sessionId, status: 'ok', questions: [observation] }
    } catch { return questionFailure(sessionId, 'QUESTION_CONTEXT_UNAVAILABLE', 'unavailable') }
  }

  /** Complete batch in question order, or the refusal code. Labels must be the
   * original option labels; no skip, no free text, single-select takes one. */
  #batch(questions: readonly PendingQuestionItem[], answers: unknown): { id: string; selected: string[] }[] | string {
    if (!Array.isArray(answers) || answers.length !== questions.length) return 'QUESTION_ANSWERS_INCOMPLETE'
    const byId = new Map<string, string[]>()
    for (const answer of answers as unknown[]) {
      if (!plainRecord(answer) || typeof answer.id !== 'string' || !Array.isArray(answer.selected) ||
          !answer.selected.every(label => typeof label === 'string')) return 'QUESTION_ANSWER_INVALID'
      if (byId.has(answer.id) || !questions.some(question => question.id === answer.id)) return 'QUESTION_ANSWERS_INCOMPLETE'
      byId.set(answer.id, answer.selected as string[])
    }
    const batch: { id: string; selected: string[] }[] = []
    for (const question of questions) {
      const selected = byId.get(question.id)
      if (selected === undefined) return 'QUESTION_ANSWERS_INCOMPLETE'
      if (selected.length === 0) return 'QUESTION_ANSWER_EMPTY'
      if (!question.multiSelect && selected.length > 1) return 'QUESTION_SINGLE_SELECT'
      if (new Set(selected).size !== selected.length ||
          !selected.every(label => question.options.some(option => option.label === label))) return 'QUESTION_ANSWER_INVALID'
      batch.push({ id: question.id, selected: [...selected] })
    }
    return batch
  }

  async respond(command: QuestionResponseCommand, signal?: AbortSignal): Promise<QuestionRpcResult> {
    const sessionId = command.sessionId
    if (!this.#connected || signal?.aborted) return questionFailure(sessionId, 'RENDERER_DISCONNECTED', 'unavailable')
    const ticket = this.#tickets.get(command.observationId)
    if (!ticket || ticket.consumed || this.#attempted.has(ticket.pending)) return questionFailure(sessionId, 'QUESTION_STALE_OR_RESPONDED')
    const observed = ticket.observation
    if (command.protocolVersion !== PROTOCOL_VERSION ||
        typeof command.commandId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(command.commandId) ||
        command.rendererId !== this.rendererId || command.generation !== this.generation ||
        command.sessionId !== observed.sessionId || command.requestId !== observed.requestId ||
        command.expiresAt !== observed.expiresAt || command.context !== observed.context ||
        Date.parse(observed.expiresAt) <= Date.now()) return questionFailure(sessionId, 'QUESTION_IDENTITY_MISMATCH')
    if (!observed.answerable) return questionFailure(sessionId, 'QUESTION_NOT_ANSWERABLE_HERE')
    const batch = this.#batch(observed.questions, command.answers)
    if (typeof batch === 'string') return questionFailure(sessionId, batch)
    try {
      const current = this.#read(sessionId)
      if (current.state !== 'open' || current.pending !== ticket.pending || current.binding !== ticket.binding ||
          current.context !== observed.context || current.pending.answer !== ticket.answer) {
        ticket.consumed = true
        return questionFailure(sessionId, 'QUESTION_REPLACED_OR_CHANGED')
      }
      // Consume synchronously BEFORE the one-shot public answer; an unconfirmed
      // settlement never authorizes a second attempt.
      ticket.consumed = true
      this.#attempted.add(ticket.pending)
      await ticket.pending.answer({ answers: batch })
      if (!this.#connected || signal?.aborted) return questionFailure(sessionId, 'QUESTION_ACK_UNAVAILABLE', 'unavailable')
      return { protocolVersion: PROTOCOL_VERSION, sessionId, commandId: command.commandId, status: 'ok' }
    } catch { return questionFailure(sessionId, 'QUESTION_RESPONSE_UNCONFIRMED', 'unavailable') }
  }
}

// `config` is whatever DSH passes: a plain object in tests, the synced-configuration Proxy in DSH 0.4.
export function apply(ctx: DshCompanionClientContext, config: unknown = {}): void {
  // Taken (and removed from the page) before any early return, so a page that
  // is not the official Desktop does not keep the pairing key in a global either.
  const resolvedConfig = resolveClientConfig(config)
  if (location.origin !== 'dsh-app://app' || !('dshDesktop' in globalThis)) {
    console.error('dsh-companion-client: official DeepSeek Harness Desktop is required')
    return
  }
  const port = boundedInteger('port', resolvedConfig.port, 27971, 1_024, 65_535)
  // Without a handed-over key this is the Host's boot ticket. An instance that
  // starts with neither (re-enabled long after its predecessor) uses the ticket
  // this page was booted with.
  const bootTicket = validToken(resolvedConfig.bootTicket) ? resolvedConfig.bootTicket
    : validToken(resolvedConfig.rendererToken) ? resolvedConfig.rendererToken : rememberedBootTicket
  if (!validToken(bootTicket)) {
    console.error('dsh-companion-client: disabled: missing or invalid pairing key')
    return
  }
  rememberedBootTicket = bootTicket
  if (typeof globalThis.crypto?.subtle?.sign !== 'function' || typeof globalThis.crypto.getRandomValues !== 'function') {
    console.error('dsh-companion-client: disabled: WebCrypto is required for renderer pairing')
    return
  }
  // Compile against the public adapter contract. No private current field or legacy fallback.
  const officialUiSession: Pick<InstalledUiSession, 'adapter'> = ctx.uiSession
  const catalog = {
    lookup: (sessionId: string) => catalogLookup(ctx.sessions.list.getSnapshot(), ctx.workspaces.list.getSnapshot(), sessionId),
  }
  const executor = new DshClientExactSessionExecutor({ uiWorkspace: ctx.uiWorkspace,
    uiSession: officialUiSession as unknown as UiSessionService, catalog }, resolvedConfig)
  ctx.provide(CLIENT_EXECUTOR_SERVICE, executor)

  ctx.effect(() => {
    const rendererId = crypto.randomUUID()
    const controllers = new Map<string, AbortController>()
    let socket: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    let retryMs = 250
    let connectingSince = 0
    let snapshotTimer: ReturnType<typeof setTimeout> | undefined
    let approvals: DshPendingApprovalExecutor | null = null
    let approvalsRelayed = false
    let approvalGeneration = 0
    let questions: DshPendingQuestionExecutor | null = null
    let reportedCapabilities = ''
    // Newest pairing key first. The older one is kept only until the Host
    // confirms the rotation, so a lost confirmation can never lock this renderer out.
    // The boot ticket is always the last resort: the Host takes it only while no
    // renderer is paired, which is what a reloaded window needs.
    let keys: string[] = [...(validToken(resolvedConfig.rendererToken) ? [resolvedConfig.rendererToken] : []),
      ...(validToken(resolvedConfig.rendererTokenFallback) ? [resolvedConfig.rendererTokenFallback] : [])]
    const candidates = () => [...new Set([...keys, bootTicket])]
    let keyIndex = 0
    let rejectedInARow = 0
    let reportedPairingFailure = false
    // The socket on which the Host proved the pairing key. Session data is
    // published only there, never to an endpoint that has not proved itself.
    let pairedSocket: WebSocket | null = null
    const reportPairingFailure = (message: string) => {
      if (reportedPairingFailure) return
      reportedPairingFailure = true
      console.error(`dsh-companion-client: ${message}`)
    }
    // Application messages leave only as authenticated frames of a paired socket.
    const frameSenders = new WeakMap<WebSocket, (value: unknown) => void>()
    const send = (value: unknown, destination = socket) => {
      if (disposed || destination === null || destination !== socket || destination.readyState !== WebSocket.OPEN) return
      frameSenders.get(destination)?.(value)
    }
    const publishCapabilities = () => {
      let capabilities: RuntimeCapabilities
      try {
        let statuses: ReadonlyMap<unknown, { readonly pendingInteraction?: unknown }> = new Map()
        try { statuses = ctx.uiSession.sessionStatus.getSnapshot() as typeof statuses } catch { /* reported below */ }
        capabilities = { composer: composerCapability(officialUiSession as unknown as UiSessionService),
          approvals: approvalCapability(statuses), questions: questionCapability(statuses),
          markRead: markReadCapability(ctx.uiSession) }
      } catch {
        capabilities = { composer: 'missing', approvals: 'missing', questions: 'missing', markRead: 'missing' }
      }
      const encoded = JSON.stringify(capabilities)
      if (encoded === reportedCapabilities) return
      reportedCapabilities = encoded
      send({ type: 'capabilities', protocolVersion: PROTOCOL_VERSION, rendererId, capabilities })
    }
    const publishSnapshot = (requestId?: string) => {
      if (disposed || socket === null || socket !== pairedSocket || socket.readyState !== WebSocket.OPEN) return
      publishCapabilities()
      let stage: 'sessions' | 'workspaces' | 'current' | 'statuses' | 'projection' | 'send' = 'sessions'
      try {
        const list = ctx.sessions.list.getSnapshot()
        stage = 'workspaces'
        const workspaces = ctx.workspaces.list.getSnapshot()
        stage = 'current'
        const current = ctx.uiSession.adapter.current.getSnapshot()?.key
        stage = 'statuses'
        const statuses = ctx.uiSession.sessionStatus.getSnapshot()
        stage = 'projection'
        const sessions = projectDesktopCatalog(list, workspaces, current, statuses)
        stage = 'send'
        send({ type: 'snapshot', protocolVersion: PROTOCOL_VERSION, rendererId,
          ...(requestId ? { requestId } : {}),
          sampledAt: new Date().toISOString(), ready: list.phase === 'ready' && workspaces.phase === 'ready' && workspaces.state !== 'error',
          sessions })
      } catch {
        send({ type: 'snapshot.error', protocolVersion: PROTOCOL_VERSION, rendererId,
          ...(requestId ? { requestId } : {}), code: 'SNAPSHOT_PROJECTION_FAILED', stage })
      }
    }
    const scheduleSnapshot = () => {
      if (disposed || snapshotTimer !== undefined) return
      // Keep projection and serialization out of the app's synchronous observer stack.
      snapshotTimer = setTimeout(() => { snapshotTimer = undefined; publishSnapshot() }, 25)
    }
    const connect = () => {
      if (disposed) return
      reconnectTimer = undefined
      let connection: WebSocket
      try {
        // No credential travels in the handshake: pairing is proved over the open socket.
        connection = new WebSocket(`ws://127.0.0.1:${port}${RENDERER_SOCKET_PATH}`, [RENDERER_SUBPROTOCOL])
      } catch {
        reconnectTimer = setTimeout(connect, retryMs)
        retryMs = Math.min(retryMs * 2, 5_000)
        return
      }
      socket = connection
      const offered = candidates()
      const key = offered[keyIndex % offered.length]!
      const clientNonce = randomNonce()
      let serverNonce = ''
      // Set once this side has verified the Host's proof. From then on the socket
      // carries frames only, in both directions.
      let channel: FrameChannel | null = null
      let pairingTimer: ReturnType<typeof setTimeout> | undefined
      let silenceTimer: ReturnType<typeof setInterval> | undefined
      let lastHostFrameAt = 0
      // Once this side gives up on the socket, nothing more is read from it or
      // written to it, even if it takes a moment to close.
      let dropped = false
      let finishedOnce = false
      let closeTimer: ReturnType<typeof setTimeout> | undefined
      let finished: (event?: { readonly code?: unknown; readonly reason?: unknown }) => void = () => {}
      const abandon = () => {
        if (dropped) return
        dropped = true
        try { connection.close() } catch { /* already closed */ }
        // A peer that does not complete the close handshake must not decide when
        // this window may reconnect.
        closeTimer = setTimeout(() => finished(), CLOSE_GRACE_MS)
      }
      const sendPlain = (value: unknown) => {
        if (disposed || socket !== connection || connection.readyState !== WebSocket.OPEN) return
        try { connection.send(JSON.stringify(value)) }
        catch { /* Relay failure must not escape into the Desktop's subscriber/UI loop. */ }
      }
      // Frames are sealed one after another so their sequence numbers match the
      // order in which they reach the socket.
      let outbound: Promise<void> = Promise.resolve()
      const sendFrame = (value: unknown) => {
        outbound = outbound.then(async () => {
          if (channel === null || dropped || disposed || socket !== connection || connection.readyState !== WebSocket.OPEN) return
          const frame = await channel.seal(value)
          if (!dropped && !disposed && socket === connection && connection.readyState === WebSocket.OPEN) connection.send(frame)
        }).catch(() => { /* Relay failure must not escape into the Desktop's subscriber/UI loop. */ })
      }
      connectingSince = Date.now()
      connection.addEventListener('open', () => {
        if (disposed || socket !== connection) return
        // A socket that never completes pairing must not keep this window waiting:
        // something that accepts the connection and stalls is not the Host.
        pairingTimer = setTimeout(() => { if (pairedSocket !== connection) abandon() }, PAIRING_TIMEOUT_MS)
        void pairingMac(key, ['renderer key-id v1']).then((mac) => {
          sendPlain({ type: 'hello', protocolVersion: PROTOCOL_VERSION, rendererId, keyId: mac.slice(0, 16), clientNonce })
        }, abandon)
      })
      const handshake = async (text: string) => {
        // Plain text is read only until the Host has proved the pairing key, and
        // nothing in it is acted on beyond the two handshake messages below.
        let message: Record<string, unknown>
        try {
          const value: unknown = JSON.parse(text)
          if (value === null || typeof value !== 'object' || Array.isArray(value)) return
          message = value as Record<string, unknown>
        } catch { return }
        if (message.type === 'pairing.rejected' && message.protocolVersion === PROTOCOL_VERSION) {
          keyIndex += 1
          rejectedInARow += 1
          if (rejectedInARow >= offered.length) {
            reportPairingFailure(message.code === 'RENDERER_ALREADY_PAIRED'
              ? 'another renderer is paired with the companion Host; this window connects when that one is gone'
              : 'the companion Host accepts none of this window\'s pairing keys; quit and reopen DeepSeek Harness Desktop')
          }
          return
        }
        if (message.type !== 'challenge' || message.protocolVersion !== PROTOCOL_VERSION || message.rendererId !== rendererId ||
            serverNonce !== '' || typeof message.serverNonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(message.serverNonce)) return
        const expected = await pairingMac(key, ['renderer server-proof v1', rendererId, clientNonce, message.serverNonce])
        if (disposed || socket !== connection) return
        if (!sameText(expected, message.serverProof)) {
          reportPairingFailure('the program on the companion port could not prove the pairing key; not connecting to it')
          abandon()
          return
        }
        serverNonce = message.serverNonce
        const proof = await pairingMac(key, ['renderer client-proof v1', rendererId, clientNonce, serverNonce])
        channel = await openFrameChannel(key, rendererId, clientNonce, serverNonce)
        sendPlain({ type: 'auth', protocolVersion: PROTOCOL_VERSION, rendererId, proof })
      }
      const receive = async (text: string) => {
        if (dropped || disposed || socket !== connection) return
        if (channel === null) {
          await handshake(text)
          return
        }
        const message = await channel.open(text)
        if (dropped || disposed || socket !== connection) return
        if (message === null) {
          // Not from the Host, altered on the way, repeated or out of order.
          reportPairingFailure('a message on the companion socket failed authentication; dropping the connection')
          abandon()
          return
        }
        lastHostFrameAt = Date.now()
        if (pairedSocket !== connection) {
          // The first frame must be the Host's "ready". A program that only passed
          // the handshake along cannot produce it.
          if (message.type !== 'ready' || message.protocolVersion !== PROTOCOL_VERSION || message.rendererId !== rendererId ||
              !Number.isSafeInteger(message.generation) || Number(message.generation) <= 0) {
            abandon()
            return
          }
          if (pairingTimer !== undefined) clearTimeout(pairingTimer)
          pairedSocket = connection
          frameSenders.set(connection, sendFrame)
          silenceTimer = setInterval(() => {
            if (dropped || Date.now() - lastHostFrameAt <= HOST_SILENCE_TIMEOUT_MS) return
            reportPairingFailure('no message from the companion Host for 15 seconds; reconnecting')
            abandon()
          }, HOST_SILENCE_CHECK_MS)
          retryMs = 250
          rejectedInARow = 0
          reportedPairingFailure = false
          approvals?.disconnect()
          // Only when the Host says, in this authenticated frame, that approvals
          // are relayed. Otherwise nothing in this page can answer one for it.
          approvals = message.approvals === true ? new DshPendingApprovalExecutor(ctx, rendererId, Number(message.generation)) : null
          approvalsRelayed = message.approvals === true
          questions?.disconnect()
          questions = new DshPendingQuestionExecutor(ctx, rendererId, Number(message.generation))
          approvalGeneration = Number(message.generation)
          reportedCapabilities = ''
          publishSnapshot()
          // Both sides derive the next key; it is never transmitted.
          const next = await pairingMac(key, ['renderer next-key v1', clientNonce, serverNonce])
          const rotatedProof = await pairingMac(next, ['renderer rotated v1', clientNonce, serverNonce])
          // A newer connection owns the key list; this one must not overwrite it.
          if (disposed || socket !== connection) return
          keys = [next, key]
          keyIndex = 0
          sendFrame({ type: 'rotated', protocolVersion: PROTOCOL_VERSION, rendererId, proof: rotatedProof })
          return
        }
        dispatch(message)
      }
      // Handled strictly in arrival order, including the asynchronous MAC checks:
      // a sequence number means nothing otherwise.
      let inbound: Promise<void> = Promise.resolve()
      connection.addEventListener('message', (event) => {
        if (disposed || socket !== connection) return
        const text = String(event.data)
        inbound = inbound.then(() => receive(text)).catch(abandon)
      })
      const dispatch = (message: Record<string, unknown>) => {
        // The Host's sign of life: receiving it as a valid frame is all it is for.
        if (message.type === 'ping') return
        if (message.type === 'rotation.confirmed' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId) {
          if (keys.length > 1 && keys[1] === key) keys = [keys[0]!]
          return
        }
        if (message.type === 'question.cancel' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId && typeof message.requestId === 'string') {
          controllers.get(message.requestId)?.abort()
          return
        }
        if (message.type === 'question.request' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId && message.generation === approvalGeneration && typeof message.requestId === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/u.test(message.requestId) && typeof message.sessionId === 'string') {
          const requestId = message.requestId
          if (controllers.has(requestId)) return
          const controller = new AbortController()
          controllers.set(requestId, controller)
          // An answer is given only within the wait the Host states, exactly as
          // for approvals; observing a question changes nothing and is not limited.
          const now = Date.now()
          const deadlineAt = message.deadlineAt
          const remaining = typeof deadlineAt === 'number' && Number.isSafeInteger(deadlineAt) ? deadlineAt - now : 0
          const timely = remaining > 0 && remaining <= APPROVAL_REQUEST_MAX_WAIT_MS
          const expiry = message.operation === 'respond' && timely ? setTimeout(() => controller.abort(), remaining) : undefined
          const result = message.operation === 'pending' ? Promise.resolve(questions?.observe(message.sessionId) ??
            questionFailure(message.sessionId, 'QUESTION_ADAPTER_UNAVAILABLE', 'unavailable')) :
            message.operation === 'respond' && !timely ?
              Promise.resolve(questionFailure(message.sessionId, 'QUESTION_REQUEST_EXPIRED', 'unavailable')) :
            message.operation === 'respond' && message.command !== null && typeof message.command === 'object' &&
            (message.command as QuestionResponseCommand).sessionId === message.sessionId && questions ?
              questions.respond(message.command as QuestionResponseCommand, controller.signal) :
              Promise.resolve(questionFailure(message.sessionId, 'INVALID_QUESTION_REQUEST'))
          void result.then(value => send({ type: 'question.result', protocolVersion: PROTOCOL_VERSION,
            rendererId, generation: message.generation, requestId, result: value }, connection)).finally(() => {
            if (expiry !== undefined) clearTimeout(expiry)
            controllers.delete(requestId)
          })
          return
        }
        if (message.type === 'read.request' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId && message.generation === approvalGeneration &&
            typeof message.requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(message.requestId) &&
            typeof message.sessionId === 'string' && typeof message.commandId === 'string') {
          const { sessionId, commandId, generation, requestId } = message
          const lookup = (id: string) => catalogLookup(ctx.sessions.list.getSnapshot(), ctx.workspaces.list.getSnapshot(), id)
          void markListedCompletionRead(lookup, ctx.uiSession, sessionId, commandId).then((result) => {
            send({ type: 'read.result', protocolVersion: PROTOCOL_VERSION, rendererId, generation, requestId, result }, connection)
          })
          return
        }
        if (message.type === 'approval.cancel' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId && typeof message.requestId === 'string') {
          controllers.get(message.requestId)?.abort()
          return
        }
        if (message.type === 'approval.request' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId && message.generation === approvalGeneration && typeof message.requestId === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/u.test(message.requestId) && typeof message.sessionId === 'string') {
          const requestId = message.requestId
          if (controllers.has(requestId)) return
          const controller = new AbortController()
          controllers.set(requestId, controller)
          // The frame shows who sent this and in which order, not when. The Host
          // states until when it waits (wall clock; both ends are on one machine).
          // A request that is past that moment, carries none, or claims a longer
          // wait than the Host ever grants is not carried out: the Host has
          // already told the Bridge that it failed. A clock step fails closed too.
          const now = Date.now()
          const deadlineAt = message.deadlineAt
          const remaining = typeof deadlineAt === 'number' && Number.isSafeInteger(deadlineAt) ? deadlineAt - now : 0
          const timely = remaining > 0 && remaining <= APPROVAL_REQUEST_MAX_WAIT_MS
          const expiry = timely ? setTimeout(() => controller.abort(), remaining) : undefined
          // Runs synchronously up to the one-shot answer, so the check above still holds there.
          const result = !approvalsRelayed ? Promise.resolve(approvalFailure(message.sessionId, 'APPROVALS_DISABLED')) :
            !timely ? Promise.resolve(approvalFailure(message.sessionId, 'APPROVAL_REQUEST_EXPIRED', 'unavailable')) :
            message.operation === 'pending' ? Promise.resolve(approvals?.observe(message.sessionId) ??
            approvalFailure(message.sessionId, 'APPROVAL_ADAPTER_UNAVAILABLE', 'unavailable')) :
            message.operation === 'respond' && message.command !== null && typeof message.command === 'object' &&
            (message.command as ApprovalResponseCommand).sessionId === message.sessionId && approvals ?
              approvals.respond(message.command as ApprovalResponseCommand, controller.signal) :
              Promise.resolve(approvalFailure(message.sessionId, 'INVALID_APPROVAL_REQUEST'))
          void result.then(value => send({ type: 'approval.result', protocolVersion: PROTOCOL_VERSION,
            rendererId, generation: message.generation, requestId, result: value }, connection)).finally(() => {
            if (expiry !== undefined) clearTimeout(expiry)
            controllers.delete(requestId)
          })
          return
        }
        if (message.type === 'snapshot.request' && message.protocolVersion === PROTOCOL_VERSION &&
            message.rendererId === rendererId && typeof message.requestId === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/u.test(message.requestId)) {
          publishSnapshot(message.requestId)
          return
        }
        if (message.type === 'cancel' && typeof message.commandId === 'string') {
          controllers.get(message.commandId)?.abort()
          controllers.delete(message.commandId)
          return
        }
        if (message.type !== 'command' || message.protocolVersion !== PROTOCOL_VERSION || !validCommand(message.command)) return
        const command = message.command
        if (controllers.has(command.commandId)) return
        const controller = new AbortController()
        controllers.set(command.commandId, controller)
        void executor.executeExact(command, controller.signal).then((result) => {
          send({ type: 'completion', protocolVersion: PROTOCOL_VERSION, rendererId, commandId: command.commandId, result }, connection)
        }, () => {
          send({ type: 'completion', protocolVersion: PROTOCOL_VERSION, rendererId, commandId: command.commandId,
            result: { status: 'unavailable', actualActiveSessionId: null, code: 'EXECUTOR_FAILURE' } }, connection)
        }).finally(() => {
          if (controllers.get(command.commandId) === controller) controllers.delete(command.commandId)
        })
      }
      // Also the close listener: a close event carries the relay's close code.
      finished = (event?: { readonly code?: unknown; readonly reason?: unknown }) => {
        if (finishedOnce) return
        finishedOnce = true
        dropped = true
        if (pairingTimer !== undefined) clearTimeout(pairingTimer)
        if (silenceTimer !== undefined) clearInterval(silenceTimer)
        if (closeTimer !== undefined) clearTimeout(closeTimer)
        if (pairedSocket === connection) pairedSocket = null
        if (socket !== connection) return
        // Visible in Desktop DevTools: the relay's close code says who ended it (4001 replaced,
        // 4008 snapshot timeout, 1006 network) when the Watch reports the renderer unavailable.
        try {
          if (event !== undefined) console.warn(`dsh-companion-client: relay closed (${String(event.code)} ${String(event.reason ?? '')})`)
        } catch { /* diagnostics only */ }
        approvals?.disconnect()
        approvals = null
        approvalsRelayed = false
        questions?.disconnect()
        questions = null
        for (const controller of controllers.values()) controller.abort()
        controllers.clear()
        if (!disposed) {
          reconnectTimer = setTimeout(connect, retryMs)
          retryMs = Math.min(retryMs * 2, 5_000)
        }
      }
      connection.addEventListener('close', finished)
      connection.addEventListener('error', () => { try { connection.close() } catch {} })
    }
    /**
     * Every heartbeat also proves the relay is either up or about to be retried. A close event
     * that never arrives, or a reconnect timer lost while the window was hidden, would otherwise
     * leave the companion permanently unavailable until the page reloads.
     */
    const heartbeatTick = () => {
      if (disposed) return
      // readyState per the WebSocket spec: 0 CONNECTING, 2 CLOSING, 3 CLOSED.
      const state = socket?.readyState
      if (reconnectTimer === undefined && (socket === null || state === 2 || state === 3)) {
        socket = null
        connect()
        return
      }
      if (state === 0 && Date.now() - connectingSince > 15_000) {
        const stuck = socket
        socket = null
        try { stuck?.close() } catch { /* replaced below */ }
        if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
        connect()
        return
      }
      publishSnapshot()
    }
    // A missing subscription degrades to the 5-second heartbeat instead of
    // preventing the relay from connecting at all.
    const unsubscribe: (() => void)[] = []
    for (const subscribe of [
      () => ctx.sessions.list.subscribe(scheduleSnapshot),
      () => ctx.workspaces.list.subscribe(scheduleSnapshot),
      () => ctx.uiSession.adapter.current.subscribe(scheduleSnapshot),
      () => ctx.uiSession.sessionStatus.subscribe(scheduleSnapshot),
    ]) {
      try {
        const dispose = subscribe()
        if (typeof dispose === 'function') unsubscribe.push(dispose)
      } catch { /* heartbeat still publishes */ }
    }
    const heartbeat = setInterval(heartbeatTick, 5_000)
    connect()
    return () => {
      disposed = true
      approvals?.disconnect()
      questions?.disconnect()
      clearInterval(heartbeat)
      if (snapshotTimer !== undefined) clearTimeout(snapshotTimer)
      for (const dispose of unsubscribe) dispose()
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
      socket?.close(1000, 'plugin disposed')
      // A module reload re-runs apply in the same page. Hand the current keys to
      // that next instance, which removes them from the global again when it
      // starts. If none starts within a few seconds they are removed anyway; a
      // later instance pairs with the boot ticket instead.
      const root = globalThis as unknown as Record<string, unknown>
      const handover = {
        port,
        ...(keys.length > 0 ? { rendererToken: keys[0] } : { rendererToken: bootTicket }),
        ...(keys.length > 1 ? { rendererTokenFallback: keys[1] } : {}),
        bootTicket,
        ...(typeof resolvedConfig.bootId === 'string' ? { bootId: resolvedConfig.bootId } : {}),
      }
      root[DSH_COMPANION_BOOT_GLOBAL] = handover
      setTimeout(() => {
        if (root[DSH_COMPANION_BOOT_GLOBAL] !== handover) return
        try { delete root[DSH_COMPANION_BOOT_GLOBAL] } catch { root[DSH_COMPANION_BOOT_GLOBAL] = undefined }
      }, HANDOVER_LIFETIME_MS)
    }
  }, 'dsh-companion-client: renderer relay')
  if (typeof resolvedConfig.bootId === 'string' && resolvedConfig.bootId.length > 0) {
    ;(globalThis as unknown as Record<string, unknown>)[DSH_COMPANION_CLIENT_READY_GLOBAL] = resolvedConfig.bootId
  }
}
