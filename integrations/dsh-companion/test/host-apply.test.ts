import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DSH_COMPANION_BOOT_GLOBAL } from '../src/client-bootstrap.js'
import { apply, loadCompanionToken, waitForCompanionToken } from '../src/index.js'
import { COMPANION_VERSION, HEALTH_PATH } from '../src/protocol.js'
import { pairRenderer, requestChallenge, signedFetch } from './fixtures/auth-client.js'

const LEGACY = ['VIBECODING_HARNESS_COMPANION_TOKEN', 'VIBECODING_HARNESS_RENDERER_TOKEN'] as const
const secret = () => randomBytes(32).toString('base64url')
const directories: string[] = []
const disposers: Array<() => Promise<void>> = []
let logged: string[] = []

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** A directory only the current user can use; files created in it inherit that. */
async function privateDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'vibecoding-companion-host-'))
  directories.push(directory)
  if (process.platform === 'win32') {
    execFileSync('icacls.exe', [directory, '/inheritance:r', '/grant:r', `${process.env.USERDOMAIN}\\${process.env.USERNAME}:(OI)(CI)(F)`], { stdio: 'ignore' })
  }
  return directory
}

async function privateTokenFile(token: string): Promise<string> {
  const path = join(await privateDirectory(), 'deepseek-harness-companion.token')
  await writeFile(path, `${token}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(path, 0o600)
  return path
}

/** The slice of the Cordis context the Host entry point uses. */
function host() {
  const injectListeners: Array<(table: unknown[]) => void> = []
  let dispose: (() => Promise<void>) | null = null
  const ctx = {
    get: () => undefined,
    on: (event: string, listener: (table: unknown[]) => void) => {
      if (event === 'webserver/index-inject') injectListeners.push(listener)
    },
    effect: (start: () => () => Promise<void>) => {
      dispose = start()
      disposers.push(() => dispose!())
    },
  }
  return {
    ctx: ctx as never,
    /** What Desktop collects when the Host becomes ready. */
    injections: () => { const table: any[] = []; for (const listener of injectListeners) listener(table); return table },
    dispose: () => dispose?.(),
    started: () => dispose !== null,
  }
}

async function listening(port: number, token: string): Promise<boolean> {
  try {
    return (await requestChallenge(`http://127.0.0.1:${port}`, token)).serverProofValid
  } catch {
    return false
  }
}

beforeEach(() => {
  logged = []
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { logged.push(`${level}: ${parts.join(' ')}`) })
  }
})

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  for (const name of LEGACY) delete process.env[name]
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

describe('Host entry point', () => {
  it('reads the token from the private file, scrubs the legacy variables and injects only a pairing ticket', async () => {
    const token = secret()
    const staleCompanion = secret()
    const staleRenderer = secret()
    process.env.VIBECODING_HARNESS_COMPANION_TOKEN = staleCompanion
    process.env.VIBECODING_HARNESS_RENDERER_TOKEN = staleRenderer
    const port = await freePort()
    const app = host()
    apply(app.ctx, { port, tokenFile: await privateTokenFile(token),
      tokenEnv: 'VIBECODING_HARNESS_COMPANION_TOKEN', rendererToken: staleRenderer })

    // Synchronously, before any agent process could be spawned by this Host.
    for (const name of LEGACY) expect(process.env[name]).toBeUndefined()
    const injected = app.injections()
    expect(injected).toHaveLength(1)
    expect(injected[0]).toMatchObject({ kind: 'global', name: DSH_COMPANION_BOOT_GLOBAL, value: { port } })
    const ticket = injected[0].value.rendererToken as string
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect([token, staleCompanion, staleRenderer]).not.toContain(ticket)
    expect(Object.keys(injected[0].value).sort()).toEqual(['bootId', 'port', 'rendererToken'])

    await expect.poll(() => listening(port, token), { timeout: 45_000, interval: 100 }).toBe(true)
    const health = await signedFetch(`http://127.0.0.1:${port}`, token, HEALTH_PATH)
    expect(health.proofValid).toBe(true)
    expect(health.json()).toMatchObject({ status: 'degraded', rendererConnected: false, companionVersion: COMPANION_VERSION,
      approvalsEnabled: false })
    // Off by default: the approval endpoints answer with a signed refusal.
    const refused = await signedFetch(`http://127.0.0.1:${port}`, token, '/v1/approvals?sessionId=00000000-0000-4000-8000-000000000001')
    expect(refused.status).toBe(403)
    expect(refused.proofValid).toBe(true)
    expect(refused.json()).toMatchObject({ error: { code: 'APPROVALS_DISABLED' } })
    // The environment values open nothing.
    expect((await signedFetch(`http://127.0.0.1:${port}`, token, HEALTH_PATH, { signWith: staleCompanion })).status).toBe(401)
    await expect(pairRenderer(port, staleRenderer)).rejects.toThrow(/UNKNOWN_KEY/u)
    const paired = await pairRenderer(port, ticket)
    paired.socket.terminate()

    const output = logged.join('\n')
    expect(output).toMatch(/warn: dsh-companion: environment variable VIBECODING_HARNESS_COMPANION_TOKEN is set and ignored/u)
    expect(output).toMatch(/warn: dsh-companion: config\.rendererToken is ignored/u)
    expect(output).toMatch(new RegExp(`info: dsh-companion: ${COMPANION_VERSION.replaceAll('.', '\\.')} listening on http://127\\.0\\.0\\.1:${port}`, 'u'))
    expect(output).toMatch(/info: dsh-companion: approvals through the companion are off/u)
    for (const value of [token, ticket, staleCompanion, staleRenderer, paired.nextKey]) expect(output).not.toContain(value)

    await app.dispose()
    expect(await listening(port, token)).toBe(false)
  }, 120_000)

  it('relays approvals only when the setting is true, and says so loudly', async () => {
    const token = secret()
    const port = await freePort()
    const app = host()
    apply(app.ctx, { port, tokenFile: await privateTokenFile(token), approvals: true })
    await expect.poll(() => listening(port, token), { timeout: 45_000, interval: 100 }).toBe(true)
    expect((await signedFetch(`http://127.0.0.1:${port}`, token, HEALTH_PATH)).json()).toMatchObject({ approvalsEnabled: true })
    // Reaches the renderer relay now (none is connected, hence unavailable rather than disabled).
    const answer = await signedFetch(`http://127.0.0.1:${port}`, token, '/v1/approvals?sessionId=00000000-0000-4000-8000-000000000001')
    expect(answer.status).toBe(503)
    expect(answer.json()).toMatchObject({ error: { code: 'RENDERER_UNAVAILABLE' } })
    expect(logged.join('\n')).toMatch(/warn: dsh-companion: approvals through the companion are ON \(approvals: true\)\. Any program that can read the token file, including an agent running in DeepSeek Harness, can answer tool approvals\./u)

    const bad = host()
    apply(bad.ctx, { port: await freePort(), tokenFile: await privateTokenFile(secret()), approvals: 'yes' as never })
    expect(bad.started()).toBe(false)
    expect(logged.join('\n')).toMatch(/disabled: approvals must be true or false/u)
  }, 120_000)

  it('keeps one pairing ticket per Host process across a re-applied plugin', async () => {
    const tokenFile = await privateTokenFile(secret())
    const first = host()
    apply(first.ctx, { port: await freePort(), tokenFile })
    const second = host()
    apply(second.ctx, { port: await freePort(), tokenFile })
    expect(second.injections()[0].value.rendererToken).toBe(first.injections()[0].value.rendererToken)
    expect(second.injections()[0].value.bootId).not.toBe(first.injections()[0].value.bootId)
  }, 120_000)

  it('stays disabled when the token file repeats a value that was published in the environment', async () => {
    const token = secret()
    process.env.VIBECODING_HARNESS_COMPANION_TOKEN = token
    const port = await freePort()
    const app = host()
    apply(app.ctx, { port, tokenFile: await privateTokenFile(token) })
    await expect.poll(() => logged.join('\n'), { timeout: 45_000, interval: 200 })
      .toMatch(/error: dsh-companion: disabled: the token file repeats a value that was published in a user environment variable/u)
    expect(logged.join('\n')).not.toContain(token)
    expect(await listening(port, token)).toBe(false)
    expect(process.env.VIBECODING_HARNESS_COMPANION_TOKEN).toBeUndefined()
  }, 180_000)

  it('stays disabled for a token in the profile, a missing token file or a weak token', async () => {
    const profileToken = secret()
    const inProfile = host()
    const port = await freePort()
    apply(inProfile.ctx, { port, token: profileToken, tokenFile: await privateTokenFile(profileToken) })
    expect(inProfile.started()).toBe(false)
    expect(inProfile.injections()).toEqual([])
    expect(logged.join('\n')).toMatch(/error: dsh-companion: disabled: config\.token is no longer supported/u)
    expect(logged.join('\n')).not.toContain(profileToken)
    expect(await listening(port, profileToken)).toBe(false)

    logged = []
    const missing = host()
    apply(missing.ctx, { port, tokenFile: join(tmpdir(), `vibecoding-absent-${randomBytes(6).toString('hex')}.token`) })
    await expect.poll(() => logged.join('\n'), { timeout: 45_000 }).toMatch(/disabled: companion token file not found.*companion:token/u)

    logged = []
    const weak = host()
    apply(weak.ctx, { port, tokenFile: await privateTokenFile('x'.repeat(43)) })
    await expect.poll(() => logged.join('\n'), { timeout: 45_000 }).toMatch(/disabled: companion token file content is not random enough/u)
    expect(await listening(port, 'x'.repeat(43))).toBe(false)
  }, 180_000)

  it('reports a busy port and binds when it becomes free', async () => {
    const token = secret()
    // Another program that answers HTTP on the companion port.
    const blocker = createHttpServer((_request, response) => { response.writeHead(200).end('{"status":"ready"}') })
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as AddressInfo).port
    const app = host()
    apply(app.ctx, { port, tokenFile: await privateTokenFile(token) })
    await expect.poll(() => logged.join('\n'), { timeout: 45_000, interval: 100 })
      .toMatch(new RegExp(`error: dsh-companion: cannot listen on 127\\.0\\.0\\.1:${port} \\(EADDRINUSE\\), attempt 1; retrying in 1s`, 'u'))
    // Whatever holds the port cannot pass for the companion.
    expect(await listening(port, token)).toBe(false)
    blocker.closeAllConnections()
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    await expect.poll(() => listening(port, token), { timeout: 45_000, interval: 100 }).toBe(true)
    const health = (await signedFetch(`http://127.0.0.1:${port}`, token, HEALTH_PATH)).json()
    expect(health.listener.failedAttempts).toBeGreaterThanOrEqual(1)
    expect(health.listener.lastErrorCode).toBe('EADDRINUSE')
  }, 180_000)

  it('picks up a token file that appears or is repaired while Desktop is running', async () => {
    const token = secret()
    const directory = await privateDirectory()
    const path = join(directory, 'deepseek-harness-companion.token')
    const failures: string[] = []
    const waiting = waitForCompanionToken(path, [], { delaysMs: [50], onFailure: (message) => failures.push(message) })
    await expect.poll(() => failures.length, { timeout: 45_000 }).toBe(1)
    expect(failures[0]).toMatch(/not found/u)
    // A private file appears, first with a placeholder, then with a real token.
    await rename(await privateTokenFile('x'.repeat(43)), path)
    await expect.poll(() => failures.join('\n'), { timeout: 30_000 }).toMatch(/not random enough/u)
    await writeFile(path, token)
    expect(await waiting).toBe(token)
    // A reason is reported when it changes, not on every attempt.
    expect(failures.filter((message) => /not found/u.test(message))).toHaveLength(1)

    const cancellation = new AbortController()
    const abandoned = waitForCompanionToken(join(directory, 'absent.token'), [], { delaysMs: [60_000],
      signal: cancellation.signal, onFailure: () => cancellation.abort() })
    expect(await abandoned).toBeNull()
  }, 180_000)

  it('compares the file token with exposed values after trimming and in constant time', async () => {
    const token = secret()
    const path = await privateTokenFile(token)
    await expect(loadCompanionToken(path, [`  ${token}\n`])).rejects.toThrow(/published in a user environment variable/u)
    expect(await loadCompanionToken(path, [secret(), ''])).toBe(token)
  }, 90_000)
})

describe('package metadata', () => {
  it('reports the package version and ships every runtime module', async () => {
    const manifest = JSON.parse(await readFile('package.json', 'utf8'))
    expect(manifest.version).toBe(COMPANION_VERSION)
    for (const module of ['auth', 'token', 'token-file', 'renderer-pairing', 'config', 'server', 'transport', 'index', 'client']) {
      expect(manifest.files, module).toContain(`lib/${module}.*`)
    }
    const patch = await readFile('cordis.patch.yml', 'utf8')
    expect(patch).not.toMatch(/token/iu)
    expect(patch).not.toMatch(/process\.env/u)
    // The default configuration written at install time keeps approvals in Desktop.
    expect(patch).toMatch(/^\s+approvals: false\s*$/mu)
  })
})
