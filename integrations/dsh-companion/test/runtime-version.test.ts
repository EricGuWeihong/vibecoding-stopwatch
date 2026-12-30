import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readRuntimeVersion } from '../src/index.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function anchor(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-anchor-'))
  directories.push(directory)
  const path = join(directory, 'package.json')
  writeFileSync(path, content)
  return path
}

function context(value: unknown) {
  return { get: (name: string) => name === 'profileContext' ? value : undefined } as never
}

describe('running DSH version for health (display only)', () => {
  it('reads the version DSH boots from via profileContext.installAnchor', () => {
    expect(readRuntimeVersion(context({ installAnchor: anchor('{"name":"@deepseek-ai/dsh","version":"0.2.3-rc.1"}') })))
      .toBe('0.2.3-rc.1')
  })

  it('never throws and never reports a malformed version', () => {
    const throwing = { get: () => { throw new Error('not provided') } } as never
    for (const ctx of [throwing, context(undefined), context({ installAnchor: anchor('{"version":"latest"}') }),
      context({ installAnchor: anchor('not json') })]) {
      const version = readRuntimeVersion(ctx)
      // The fallback resolves the baseline devDependency in this checkout.
      expect(version === null || /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)).toBe(true)
      expect(version).not.toBe('latest')
    }
  })
})
