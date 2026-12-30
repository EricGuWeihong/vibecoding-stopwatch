import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  createClientBootstrapInjection,
  DSH_COMPANION_BOOT_GLOBAL,
  DSH_COMPANION_CLIENT_READY_GLOBAL,
  readClientBootstrap,
} from '../src/client-bootstrap.js'

const TICKET = randomBytes(32).toString('base64url')
const OTHER_TICKET = randomBytes(32).toString('base64url')

describe('DSH client bootstrap', () => {
  it('creates a structured webserver global injection', () => {
    const injection = createClientBootstrapInjection({
      port: 27_971,
      rendererToken: TICKET,
      bootId: 'boot-1',
    })

    expect(injection).toEqual({
      kind: 'global',
      name: DSH_COMPANION_BOOT_GLOBAL,
      value: {
        port: 27_971,
        rendererToken: TICKET,
        bootId: 'boot-1',
      },
    })
    expect(Object.isFrozen(injection.value)).toBe(true)
  })

  it('reads only supported fields from the injected global', () => {
    expect(readClientBootstrap({
      [DSH_COMPANION_BOOT_GLOBAL]: {
        port: 27_972,
        rendererToken: OTHER_TICKET,
        bootId: 'boot-2',
        ignored: 'value',
      },
    })).toEqual({
      port: 27_972,
      rendererToken: OTHER_TICKET,
      bootId: 'boot-2',
    })
    expect(readClientBootstrap({ [DSH_COMPANION_BOOT_GLOBAL]: 'invalid' })).toEqual({})
  })

  it('does not force reload the official Desktop document or destroy drafts on a slow boot', () => {
    const host = readFileSync('src/index.ts', 'utf8')
    const client = readFileSync('src/client.ts', 'utf8')
    expect(host + client).not.toContain('location.reload')
    expect(DSH_COMPANION_CLIENT_READY_GLOBAL).toContain('CLIENT_READY')
  })
})
