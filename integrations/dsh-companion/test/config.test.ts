import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LEGACY_SECRET_ENVIRONMENT, resolveConfig, scrubLegacyEnvironment } from '../src/config.js'
import { defaultTokenFilePath } from '../src/token-file.js'

const LOCAL = process.platform === 'win32' ? { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' } : { XDG_CONFIG_HOME: '/home/dev/.config' }
const secret = () => randomBytes(32).toString('base64url')

describe('resolveConfig', () => {
  it('reads the token from the private file the Bridge uses, never from the environment or the profile', () => {
    const config = resolveConfig({}, { ...LOCAL })
    expect(config.tokenFile).toBe(defaultTokenFilePath({ environment: LOCAL }))
    expect(config.tokenFile).toMatch(/deepseek-harness-companion\.token$/u)
    expect(config).not.toHaveProperty('token')
    expect(config).not.toHaveProperty('rendererToken')
    expect(config.warnings).toEqual([])
  })

  it('locates the default token file per platform, next to the Bridge configuration', () => {
    expect(defaultTokenFilePath({ platform: 'win32', environment: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' } }))
      .toBe('C:\\Users\\dev\\AppData\\Local\\VibeCoding\\deepseek-harness-companion.token')
    expect(defaultTokenFilePath({ platform: 'darwin', homeDirectory: '/Users/dev', environment: {} }))
      .toBe('/Users/dev/Library/Application Support/VibeCoding/deepseek-harness-companion.token')
    expect(defaultTokenFilePath({ platform: 'linux', homeDirectory: '/home/dev', environment: {} }))
      .toBe('/home/dev/.config/vibecoding/deepseek-harness-companion.token')
    expect(defaultTokenFilePath({ platform: 'linux', homeDirectory: '/home/dev', environment: { XDG_CONFIG_HOME: '/cfg' } }))
      .toBe('/cfg/vibecoding/deepseek-harness-companion.token')
    expect(() => defaultTokenFilePath({ platform: 'win32', environment: {} })).toThrow(/LOCALAPPDATA/u)
  })

  it('rejects a token written into the plugin configuration without repeating it', () => {
    const token = secret()
    let message = ''
    try { resolveConfig({ token }, { ...LOCAL }) } catch (error) { message = (error as Error).message }
    expect(message).toMatch(/config\.token is no longer supported/u)
    expect(message).not.toContain(token)
  })

  it('ignores the legacy environment settings and schedules those variables for removal', () => {
    const companion = secret()
    const renderer = secret()
    const custom = secret()
    const config = resolveConfig(
      { tokenEnv: 'MY_COMPANION_TOKEN', rendererToken: renderer },
      { ...LOCAL, VIBECODING_HARNESS_COMPANION_TOKEN: companion, VIBECODING_HARNESS_RENDERER_TOKEN: renderer,
        MY_COMPANION_TOKEN: custom },
    )
    expect([...config.scrubEnvironment].sort()).toEqual(
      ['MY_COMPANION_TOKEN', 'VIBECODING_HARNESS_COMPANION_TOKEN', 'VIBECODING_HARNESS_RENDERER_TOKEN'])
    const warnings = config.warnings.join('\n')
    expect(warnings).toMatch(/config\.tokenEnv is ignored/u)
    expect(warnings).toMatch(/config\.rendererToken is ignored/u)
    for (const name of ['MY_COMPANION_TOKEN', ...LEGACY_SECRET_ENVIRONMENT]) {
      expect(warnings).toContain(`environment variable ${name} is set and ignored`)
    }
    for (const value of [companion, renderer, custom]) expect(warnings).not.toContain(value)
    expect(JSON.stringify(config)).not.toContain(companion)
  })

  it('always resolves the listener to IPv4 loopback and bounds numeric settings', () => {
    const config = resolveConfig({}, { ...LOCAL })
    expect(config.host).toBe('127.0.0.1')
    expect(config.port).toBe(27_971)
    expect(() => resolveConfig({ port: 80 }, { ...LOCAL })).toThrow(/port must be an integer/u)
    expect(() => resolveConfig({ maxRequestBytes: 1 }, { ...LOCAL })).toThrow(/maxRequestBytes/u)
  })

  it('keeps approvals off unless the setting is the literal true', () => {
    expect(resolveConfig({}, { ...LOCAL }).approvals).toBe(false)
    expect(resolveConfig({ approvals: false }, { ...LOCAL }).approvals).toBe(false)
    expect(resolveConfig({ approvals: true }, { ...LOCAL }).approvals).toBe(true)
    for (const approvals of ['true', 1, 'yes', null]) {
      expect(() => resolveConfig({ approvals } as never, { ...LOCAL })).toThrow(/approvals must be true or false/u)
    }
  })

  it('accepts only an absolute token file path', () => {
    const absolute = resolve('fixtures', 'companion.token')
    expect(resolveConfig({ tokenFile: absolute }, {}).tokenFile).toBe(absolute)
    for (const tokenFile of ['relative/companion.token', '', `${absolute}\ninjected`, 'x'.repeat(2_000)]) {
      expect(() => resolveConfig({ tokenFile }, { ...LOCAL })).toThrow(/tokenFile must be an absolute path/u)
    }
  })
})

describe('scrubLegacyEnvironment', () => {
  it('removes the variables and returns what they exposed', () => {
    const companion = secret()
    const env: NodeJS.ProcessEnv = { VIBECODING_HARNESS_COMPANION_TOKEN: companion, VIBECODING_HARNESS_RENDERER_TOKEN: '', KEEP: 'yes' }
    expect(scrubLegacyEnvironment(LEGACY_SECRET_ENVIRONMENT, env)).toEqual([companion])
    expect(env).toEqual({ KEEP: 'yes' })
    expect(scrubLegacyEnvironment(LEGACY_SECRET_ENVIRONMENT, env)).toEqual([])
  })
})
