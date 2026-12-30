import { randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  createClientBootstrapInjection,
  type DshCompanionIndexInjection,
} from './client-bootstrap.js'
import { resolveConfig, scrubLegacyEnvironment, type Config } from './config.js'
import { createCompanionServer, listenWithRetry, type CompanionServer } from './server.js'
import { BASELINE_RUNTIME, COMPANION_VERSION } from './protocol.js'
import { processRendererPairingState, RendererPairing } from './renderer-pairing.js'
import { readPrivateTokenFile } from './token-file.js'
import { createHostToClientTransport } from './transport.js'

export const name = 'vibecoding-deepseek-harness-companion'

export type { CommandExecutionResult, ExactSessionExecutor } from './execution.js'
export type { Config, ResolvedConfig } from './config.js'
export { DEFAULT_TOKEN_ENV, LEGACY_SECRET_ENVIRONMENT, resolveConfig } from './config.js'
export { BASELINE_RUNTIME, COMMAND_PATH, COMPANION_OPERATIONS, HEALTH_PATH, PROTOCOL_VERSION,
  APPROVALS_PATH, APPROVAL_RESPONSE_PATH, AUTH_CHALLENGE_PATH, COMPANION_VERSION,
  QUESTIONS_PATH, QUESTION_RESPONSE_PATH, SESSION_WAITING_STATES } from './protocol.js'
export { assertHighEntropyToken } from './token.js'
export { defaultTokenFilePath, readPrivateTokenFile } from './token-file.js'
export type {
  CompanionHealthResponse,
  CompanionCommand,
  CompanionOperation,
  CompanionResponse,
  ProtocolErrorResponse,
  ApprovalResponseCommand, ApprovalRpcResult, PendingApprovalObservation,
  CompanionSession, CompanionSessionWaiting, PendingQuestionItem, PendingQuestionObservation, PendingQuestionOption,
  QuestionAnswerSelection, QuestionResponseCommand, QuestionRpcResult,
} from './protocol.js'
export { createCompanionServer, listenWithRetry } from './server.js'
export type { CompanionServer, CompanionServerAddress, CompanionServerOptions } from './server.js'
export { RendererPairing } from './renderer-pairing.js'
export { createHostToClientTransport, RendererRelayTransport } from './transport.js'
export { RENDERER_SOCKET_PATH } from './transport.js'
export type { HostToClientTransport, RendererRelayOptions } from './transport.js'

function versionAt(packageJsonPath: string): string | null {
  const manifest: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  const version = manifest !== null && typeof manifest === 'object' ? (manifest as Record<string, unknown>).version : undefined
  return typeof version === 'string' && version.length <= 64 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)
    ? version : null
}

/** Read the running DSH version for display. DSH defines it as its own package
 * version; profileContext.installAnchor is the package.json it boots from. */
export function readRuntimeVersion(ctx: Pick<Context, 'get'>): string | null {
  try {
    const profile = ctx.get('profileContext' as never) as { installAnchor?: unknown } | undefined
    if (typeof profile?.installAnchor === 'string') {
      const version = versionAt(profile.installAnchor)
      if (version !== null) return version
    }
  } catch { /* fall through */ }
  try {
    // Every @deepseek-ai/dsh-* package in an installation carries the same version.
    return versionAt(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-api-session-controller/package.json')))
  } catch {
    return null
  }
}

function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Read the Bridge token from its private file. A file that still holds a value
 * published through a legacy environment variable is refused: every process of
 * the user could already read that value.
 */
export async function loadCompanionToken(tokenFile: string, exposedValues: readonly string[]): Promise<string> {
  const token = await readPrivateTokenFile(tokenFile)
  if (exposedValues.some((value) => sameSecret(value.trim(), token))) {
    throw new Error('the token file repeats a value that was published in a user environment variable; ' +
      'generate a new token with the companion:token command and delete the variable')
  }
  return token
}

export interface TokenWaitOptions {
  readonly signal?: AbortSignal
  /** Delay before each new attempt; the last value repeats. */
  readonly delaysMs?: readonly number[]
  /** Called when an attempt fails with a reason different from the previous one. */
  readonly onFailure?: (message: string, retryInMs: number) => void
}

export const DEFAULT_TOKEN_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000]

/**
 * Load the token, trying again until it works or the signal aborts. A token
 * file that is created or repaired while Desktop is running is picked up
 * without a restart, and a permission check that timed out once does not leave
 * the companion disabled. Resolves null when aborted.
 */
export async function waitForCompanionToken(
  tokenFile: string,
  exposedValues: readonly string[],
  options: TokenWaitOptions = {},
): Promise<string | null> {
  const delays = options.delaysMs?.length ? options.delaysMs : DEFAULT_TOKEN_RETRY_DELAYS_MS
  let lastMessage = ''
  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) return null
    try {
      return await loadCompanionToken(tokenFile, exposedValues)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'the companion token could not be loaded'
      const retryInMs = delays[Math.min(attempt, delays.length) - 1]!
      if (message !== lastMessage) options.onFailure?.(message, retryInMs)
      lastMessage = message
      if (options.signal?.aborted) return null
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

export function apply(ctx: Context, config: Config = {}): void {
  let resolved: ReturnType<typeof resolveConfig>
  try {
    resolved = resolveConfig(config)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'invalid configuration'
    console.error(`dsh-companion: disabled: ${message}`)
    return
  }
  for (const warning of resolved.warnings) console.warn(`dsh-companion: ${warning}`)
  // Hygiene, not a guarantee: this only keeps processes this Host starts from
  // now on from inheriting the variables. Desktop's own processes, anything
  // started earlier and every other program of the user still hold their copy.
  // What makes those copies worthless is a rotated token (the file check below
  // refuses a token that equals one of these values) and deleting the variables
  // for the user account.
  const exposedValues = scrubLegacyEnvironment(resolved.scrubEnvironment)

  const runtimeVersion = readRuntimeVersion(ctx)
  const pairing = new RendererPairing(processRendererPairingState())
  const bootId = randomUUID()

  const indexContext = ctx as Context & {
    on(event: 'webserver/index-inject', listener: (table: DshCompanionIndexInjection[]) => void): void
  }
  // Registered synchronously: Desktop collects this table once, when the Host
  // becomes ready. The value is the renderer boot ticket, not the Bridge token.
  indexContext.on('webserver/index-inject', (table) => {
    table.push(createClientBootstrapInjection({
      port: resolved.port,
      rendererToken: pairing.bootTicket,
      bootId,
    }))
  })

  ctx.effect(() => {
    const cancellation = new AbortController()
    let companion: CompanionServer | null = null
    void (async () => {
      const token = await waitForCompanionToken(resolved.tokenFile, exposedValues, {
        signal: cancellation.signal,
        onFailure: (message, retryInMs) => {
          console.error(`dsh-companion: disabled: ${message}. Checking again in ${Math.round(retryInMs / 1_000)}s, then at longer intervals.`)
        },
      })
      if (token === null || cancellation.signal.aborted) return
      companion = createCompanionServer({
        host: resolved.host,
        port: resolved.port,
        token,
        maxRequestBytes: resolved.maxRequestBytes,
        maxDraftChars: resolved.maxDraftChars,
        replayTtlMs: resolved.replayTtlMs,
        maxReplayEntries: resolved.maxReplayEntries,
        transport: createHostToClientTransport(pairing, { approvals: resolved.approvals }),
        runtimeVersion,
        approvals: resolved.approvals,
      })
      const address = await listenWithRetry(companion, {
        signal: cancellation.signal,
        onFailure: ({ attempt, code, retryInMs }) => {
          // Every attempt for the first minute, then one line in ten.
          if (attempt > 6 && attempt % 10 !== 0) return
          console.error(`dsh-companion: cannot listen on ${resolved.host}:${resolved.port} (${code}), attempt ${attempt}; ` +
            `retrying in ${Math.round(retryInMs / 1_000)}s. The Bridge cannot reach this companion until the port is free.`)
        },
      })
      if (cancellation.signal.aborted) {
        // Disposed while the bind was in flight: do not leave the port open.
        await companion.close()
        return
      }
      console.info(`dsh-companion: ${COMPANION_VERSION} listening on http://${address.host}:${address.port}`)
      console.info('dsh-companion: renderer relay attached; waiting for the DSH client module')
      if (resolved.approvals) {
        console.warn('dsh-companion: approvals through the companion are ON (approvals: true). Any program that can read ' +
          'the token file, including an agent running in DeepSeek Harness, can answer tool approvals.')
      } else {
        console.info('dsh-companion: approvals through the companion are off; tool approvals are answered in Desktop')
      }
      console.info(`dsh-companion: DSH runtime ${runtimeVersion ?? 'unknown'}, built against ${BASELINE_RUNTIME}`)
    })().catch((error: unknown) => {
      if (cancellation.signal.aborted) return
      const message = error instanceof Error ? error.message : 'unknown startup failure'
      console.error(`dsh-companion: disabled: ${message}`)
    })

    return async () => {
      cancellation.abort()
      await companion?.close()
    }
  }, 'dsh-companion: loopback companion endpoint')
}
