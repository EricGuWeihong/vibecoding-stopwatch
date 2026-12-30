import { isAbsolute } from 'node:path'

import { defaultTokenFilePath } from './token-file.js'

/**
 * Environment variables that carried secrets up to 0.1.7. A user-level variable
 * is inherited by every process the user starts, including the shells of the
 * agents this companion supervises, so they are no longer read. The Host removes
 * them from its own environment, which only affects processes it starts later;
 * the protection is that a token file repeating one of their values is refused,
 * so the value every other process may still hold has to be rotated away.
 */
export const LEGACY_SECRET_ENVIRONMENT = [
  'VIBECODING_HARNESS_COMPANION_TOKEN',
  'VIBECODING_HARNESS_RENDERER_TOKEN',
] as const

/** @deprecated The token is read from `tokenFile`; this name is only scrubbed. */
export const DEFAULT_TOKEN_ENV = LEGACY_SECRET_ENVIRONMENT[0]

export interface Config {
  port?: number
  /** Absolute path of the private token file. Defaults to the file the Bridge uses. */
  tokenFile?: string
  /** Rejected since 0.1.8: a token in the DSH profile is readable by every agent tool. */
  token?: string
  /** Ignored since 0.1.8, apart from removing that variable from the Host environment. */
  tokenEnv?: string
  /** Ignored since 0.1.8: the Host creates the renderer pairing key itself. */
  rendererToken?: string
  /**
   * Let a token holder observe and answer tool approvals of DeepSeek Harness
   * tasks. Off unless set to true. DeepSeek Harness cannot keep its own agents
   * from reading the token file, so with this on an agent running in DeepSeek
   * Harness can approve its own tool calls.
   */
  approvals?: boolean
  maxRequestBytes?: number
  maxDraftChars?: number
  replayTtlMs?: number
  maxReplayEntries?: number
}

export interface ResolvedConfig {
  host: '127.0.0.1'
  port: number
  tokenFile: string
  /** Variables to remove from the Host environment before any child process starts. */
  scrubEnvironment: readonly string[]
  /** Human-readable notes about ignored legacy settings. Never contain values. */
  warnings: readonly string[]
  approvals: boolean
  maxRequestBytes: number
  maxDraftChars: number
  replayTtlMs: number
  maxReplayEntries: number
}

function boundedInteger(name: string, value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return resolved
}

function resolveTokenFile(configured: string | undefined, env: NodeJS.ProcessEnv): string {
  if (configured === undefined) return defaultTokenFilePath({ environment: env })
  if (typeof configured !== 'string' || configured.length === 0 || configured.length > 1_024 ||
      /[\u0000\r\n]/u.test(configured) || !isAbsolute(configured)) {
    throw new Error('tokenFile must be an absolute path')
  }
  return configured
}

export function resolveConfig(config: Config = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  if (config.token !== undefined) {
    throw new Error('config.token is no longer supported: remove it from the DSH profile and keep the token ' +
      'only in the private token file (see the README section "Token provisioning")')
  }
  if (config.approvals !== undefined && typeof config.approvals !== 'boolean') {
    throw new Error('approvals must be true or false')
  }
  // Only the literal true enables it; an absent setting keeps approvals in Desktop.
  const approvals = config.approvals === true
  const warnings: string[] = []
  const scrubEnvironment = new Set<string>(LEGACY_SECRET_ENVIRONMENT)
  if (config.tokenEnv !== undefined) {
    if (typeof config.tokenEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(config.tokenEnv)) {
      scrubEnvironment.add(config.tokenEnv)
    }
    warnings.push('config.tokenEnv is ignored: the token is read from the private token file')
  }
  if (config.rendererToken !== undefined) {
    warnings.push('config.rendererToken is ignored: the Host creates the renderer pairing key itself')
  }
  for (const name of scrubEnvironment) {
    if (env[name] !== undefined) {
      warnings.push(`environment variable ${name} is set and ignored; delete it for the user account ` +
        'and treat any token it held as disclosed')
    }
  }

  return {
    host: '127.0.0.1',
    port: boundedInteger('port', config.port, 27971, 1_024, 65_535),
    tokenFile: resolveTokenFile(config.tokenFile, env),
    scrubEnvironment: [...scrubEnvironment],
    warnings,
    approvals,
    maxRequestBytes: boundedInteger('maxRequestBytes', config.maxRequestBytes, 16_384, 1_024, 65_536),
    maxDraftChars: boundedInteger('maxDraftChars', config.maxDraftChars, 8_192, 0, 32_768),
    replayTtlMs: boundedInteger('replayTtlMs', config.replayTtlMs, 300_000, 1_000, 3_600_000),
    maxReplayEntries: boundedInteger('maxReplayEntries', config.maxReplayEntries, 1_024, 1, 10_000),
  }
}

/**
 * Remove the legacy secret variables from an environment and return the values
 * they held, so the caller can refuse a token file that still equals one of them.
 * Removal does not reach processes that already inherited the variables.
 */
export function scrubLegacyEnvironment(names: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const exposed: string[] = []
  for (const name of names) {
    const value = env[name]
    if (typeof value === 'string' && value.length > 0) exposed.push(value)
    delete env[name]
  }
  return exposed
}
