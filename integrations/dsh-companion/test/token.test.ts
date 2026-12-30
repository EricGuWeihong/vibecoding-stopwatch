import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertHighEntropyToken, isHighEntropyToken } from '../src/token.js'
import { defaultTokenFilePath, readPrivateTokenFile, systemPowerShellPath, TOKEN_FILE_NAME, windowsPrivateAclScript } from '../src/token-file.js'
import { loadDshCompanionConfig } from '../../../bridge/src/providers/dsh/companion-config.ts'
import { assertHighEntropyToken as bridgeAssert } from '../../../bridge/src/providers/dsh/companion-token.ts'
import { DSH_COMPANION_CONFIG_FILE, DSH_COMPANION_TOKEN_FILE, main as companionTokenCli } from '../../../bridge/src/providers/dsh/companion-token-cli.ts'
import { defaultBridgeConfigDirectory } from '../../../bridge/src/runtime/user-config-paths.ts'

const WEAK = [
  'x'.repeat(43), // accepted by every release up to 0.1.7
  'a'.repeat(64),
  'ab'.repeat(22),
  '0123456789abcdef'.repeat(3),
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
  `${'0123456789'.repeat(4)}abcd`,
  `${'password'.repeat(5)}1234`,
  `${'A'.repeat(30)}${randomBytes(10).toString('base64url')}`,
  'aAbBcCdDeEfFgG'.repeat(4).slice(0, 44),
]
const MALFORMED: unknown[] = [undefined, null, 42, '', 'short', 'a'.repeat(42), 'a'.repeat(257),
  `${'Ab3_'.repeat(10)}+/=`, randomBytes(31).toString('base64url'), `${randomBytes(32).toString('base64url')}==`,
  randomBytes(33).toString('base64url').padEnd(45, 'A')]

describe('token entropy check', () => {
  it('accepts tokens from the OS generator', () => {
    for (let count = 0; count < 2_000; count += 1) assertHighEntropyToken(randomBytes(32).toString('base64url'))
    for (const bytes of [32, 33, 34, 48, 64, 192]) expect(isHighEntropyToken(randomBytes(bytes).toString('base64url'))).toBe(true)
  })

  it('rejects malformed values', () => {
    for (const value of MALFORMED) expect(() => assertHighEntropyToken(value)).toThrow(/32 random bytes/u)
  })

  it('rejects well-formed placeholders and never repeats them in the message', () => {
    for (const value of WEAK) {
      let message = ''
      try { assertHighEntropyToken(value, 'test token') } catch (error) { message = (error as Error).message }
      expect(message, value).toMatch(/test token is not random enough/u)
      expect(message).not.toContain(value)
      expect(isHighEntropyToken(value)).toBe(false)
    }
  })

  it('agrees with the Bridge implementation, so one side never accepts what the other refuses', () => {
    const accepts = (check: (token: unknown) => void, value: unknown) => { try { check(value); return true } catch { return false } }
    const samples: unknown[] = [...WEAK, ...MALFORMED]
    for (let count = 0; count < 500; count += 1) {
      const random = randomBytes(32).toString('base64url')
      // Random tokens, and the same tokens damaged in ways close to the thresholds.
      samples.push(random, random.slice(0, 22).repeat(2), `${random.slice(0, 30)}${'A'.repeat(13)}`,
        `${random.slice(0, 34)}${'A'.repeat(9)}`, random.replace(/[a-m]/gu, 'a'), random.replace(/[A-Zn-z0-9]/gu, 'B'))
    }
    for (const value of samples) expect(accepts(assertHighEntropyToken, value), String(value)).toBe(accepts(bridgeAssert, value))
  })
})

describe('private token file', () => {
  const directories: string[] = []
  afterEach(async () => {
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
  })
  const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
  /** A directory only the current user can use. */
  async function privateDirectory(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'vibecoding-companion-plugin-'))
    directories.push(directory)
    if (process.platform === 'win32') execFileSync('icacls.exe', [directory, '/inheritance:r', '/grant:r', `${me}:(OI)(CI)(F)`], { stdio: 'ignore' })
    return directory
  }
  async function tokenFile(content: string, directory?: string): Promise<string> {
    const path = join(directory ?? await privateDirectory(), 'deepseek-harness-companion.token')
    await writeFile(path, content, { mode: 0o600 })
    if (process.platform === 'win32') {
      // What the companion:token command produces: no inheritance, current user only.
      execFileSync('icacls.exe', [path, '/inheritance:r', '/grant:r', `${me}:(F)`], { stdio: 'ignore' })
    } else {
      await chmod(path, 0o600)
    }
    return path
  }

  it('reads the file the companion:token command writes, and the Bridge loads the same token', async () => {
    const directory = await privateDirectory()
    const output: string[] = []
    await companionTokenCli(['--config-dir', directory], { environment: {}, write: (text) => output.push(text) })
    expect(DSH_COMPANION_TOKEN_FILE).toBe(TOKEN_FILE_NAME)
    const token = await readPrivateTokenFile(join(directory, TOKEN_FILE_NAME))
    expect(await loadDshCompanionConfig(join(directory, DSH_COMPANION_CONFIG_FILE))).toEqual({ port: 27971, token })
    expect(output.join('')).not.toContain(token)
  }, 120_000)

  it('defaults to the Bridge configuration directory on every platform', () => {
    for (const options of [
      { platform: 'win32' as const, homeDirectory: 'C:\\Users\\dev', environment: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' } },
      { platform: 'darwin' as const, homeDirectory: '/Users/dev', environment: {} },
      { platform: 'linux' as const, homeDirectory: '/home/dev', environment: {} },
      { platform: 'linux' as const, homeDirectory: '/home/dev', environment: { XDG_CONFIG_HOME: '/cfg' } },
    ]) {
      const separator = options.platform === 'win32' ? '\\' : '/'
      expect(defaultTokenFilePath(options)).toBe(`${defaultBridgeConfigDirectory(options)}${separator}${TOKEN_FILE_NAME}`)
    }
  })

  it('reads a private token and tolerates a trailing newline', async () => {
    const token = randomBytes(32).toString('base64url')
    expect(await readPrivateTokenFile(await tokenFile(`${token}\n`))).toBe(token)
    expect(await readPrivateTokenFile(await tokenFile(`${token}\r\n`))).toBe(token)
  }, 90_000)

  it('refuses a file other local accounts can read', async () => {
    const token = randomBytes(32).toString('base64url')
    const path = await tokenFile(token)
    if (process.platform === 'win32') {
      execFileSync('icacls.exe', [path, '/grant', '*S-1-5-32-545:(R)'], { stdio: 'ignore' }) // BUILTIN\Users
    } else {
      await chmod(path, 0o644)
    }
    let message = ''
    try { await readPrivateTokenFile(path) } catch (error) { message = (error as Error).message }
    expect(message).toMatch(process.platform === 'win32'
      ? /companion token file must be accessible only to the current Windows user \(ACL check exit 22\)/u
      : /readable only by the current user/u)
    expect(message).not.toContain(token)
  }, 90_000)

  it('refuses a private file in a directory other accounts can change, unless it is the default location', async () => {
    const token = randomBytes(32).toString('base64url')
    // A fresh temporary directory: on Windows it inherits entries for other
    // principals, elsewhere it is made group-writable here.
    const directory = await mkdtemp(join(tmpdir(), 'vibecoding-companion-plugin-'))
    directories.push(directory)
    if (process.platform === 'win32') execFileSync('icacls.exe', [directory, '/grant', '*S-1-5-32-545:(OI)(CI)(M)'], { stdio: 'ignore' })
    else await chmod(directory, 0o770)
    const path = await tokenFile(token, directory)
    let message = ''
    try { await readPrivateTokenFile(path) } catch (error) { message = (error as Error).message }
    expect(message).toMatch(process.platform === 'win32'
      ? /the directory of the companion token file must be accessible only to the current Windows user \(ACL check exit 32\)/u
      : /directory of the companion token file must be owned by the current user and not writable by others/u)
    expect(message).not.toContain(token)
    // The default location is created by the companion's own tooling and is not held to this rule.
    expect(await readPrivateTokenFile(path, { checkDirectory: false })).toBe(token)
  }, 90_000)

  it('locates Windows PowerShell by full path and fails rather than searching PATH', () => {
    expect(systemPowerShellPath({ SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(systemPowerShellPath({ windir: 'D:\\WinNT' })).toBe('D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    for (const environment of [{}, { SystemRoot: '' }, { SystemRoot: 'Windows' }, { SystemRoot: '\\\\server\\share' },
      { SystemRoot: 'C:\\Windows\\..\\Temp' }, { SystemRoot: 'C:\\Win"dows' }, { SystemRoot: 'C:/Windows' }]) {
      expect(() => systemPowerShellPath(environment)).toThrow(/system directory is unknown/u)
    }
    // SIDs are read directly; no account name is translated.
    const script = windowsPrivateAclScript()
    expect(script).toContain('GetOwner($sid)')
    expect(script).toContain('GetAccessRules($true,$true,$sid)')
    expect(script).not.toMatch(/NTAccount|\.Translate\(/u)
  })

  it('explains how to create a missing file and refuses directories, links, oversized and weak content', async () => {
    const directory = await privateDirectory()
    await expect(readPrivateTokenFile(join(directory, 'absent.token'))).rejects.toThrow(/not found.*companion:token/u)
    await expect(readPrivateTokenFile(directory)).rejects.toThrow(/small regular file/u)
    await expect(readPrivateTokenFile(await tokenFile(''))).rejects.toThrow(/small regular file/u)
    await expect(readPrivateTokenFile(await tokenFile('A'.repeat(600)))).rejects.toThrow(/small regular file/u)
    const weak = 'x'.repeat(43)
    let message = ''
    try { await readPrivateTokenFile(await tokenFile(weak)) } catch (error) { message = (error as Error).message }
    expect(message).toMatch(/companion token file content is not random enough/u)
    expect(message).not.toContain(weak)

    const target = await tokenFile(randomBytes(32).toString('base64url'))
    const link = join(directory, 'link.token')
    let linked = true
    try { await symlink(target, link) } catch { linked = false } // needs a privilege on Windows
    if (linked) await expect(readPrivateTokenFile(link)).rejects.toThrow(/not a link/u)
  }, 90_000)
})
