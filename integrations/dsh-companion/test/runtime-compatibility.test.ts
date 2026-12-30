import { readFile } from 'node:fs/promises'
import semver from 'semver'
import { describe, expect, it } from 'vitest'
import { BASELINE_RUNTIME } from '../src/protocol.js'

// Hermetic: checks the declared range and the type baseline in node_modules only.
// The DSH installed on this machine is checked by `pnpm run compat`.
const supportedRange = '>=0.4.0-rc.1 <0.5.0-0'
// Type-only devDependencies still pin 0.2.2-rc.5; the runtime shapes the adapter
// relies on were verified against 0.4.0-rc.1 (BASELINE_RUNTIME) by `pnpm run compat`.
const typesBaseline = '0.2.2-rc.5'
const baselinePackages = [
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-workspace',
]

async function manifest(): Promise<any> {
  return JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
}

describe('release runtime compatibility', () => {
  it('declares one bounded range for the whole 0.4 line, without an exemption', async () => {
    const pkg = await manifest()
    expect(pkg.version).toBe('0.2.2')
    expect(pkg.engines.dsh).toBe(supportedRange)
    for (const [name, range] of Object.entries(pkg.peerDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) expect(range, name).toBe(supportedRange)
    }
    expect(pkg.peerDependenciesMeta['@deepseek-ai/dsh-client-ui-approval'].optional).toBe(true)
    expect(pkg.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-session-status')
  })

  it('accepts later 0.4 releases and refuses 0.5 and anything before 0.4.0-rc.1', () => {
    const accepts = (version: string) => semver.satisfies(version, supportedRange, { includePrerelease: true })
    for (const version of ['0.4.0-rc.1', '0.4.0-rc.10', '0.4.0', '0.4.1-alpha.1', '0.4.9']) expect(accepts(version), version).toBe(true)
    for (const version of ['0.4.0-alpha.3', '0.3.0', '0.2.2-rc.5', '0.5.0-0', '0.5.0']) expect(accepts(version), version).toBe(false)
  })

  it('reports a verified baseline inside the range and compiles against the pinned type baseline', async () => {
    const pkg = await manifest()
    expect(semver.satisfies(BASELINE_RUNTIME, supportedRange, { includePrerelease: true })).toBe(true)
    for (const name of baselinePackages) {
      const installed = JSON.parse(await readFile(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8'))
      expect(pkg.devDependencies[name], name).toBe(typesBaseline)
      expect(installed.version, name).toBe(typesBaseline)
    }
  })

  it('compiles against the baseline session declarations the adapter relies on', async () => {
    const declaration = await readFile(new URL('../node_modules/@deepseek-ai/dsh-client-ui-session/lib/types/client/index.d.ts', import.meta.url), 'utf8')
    expect(declaration).toContain('readonly sessionStatus: HostObservable<SessionStatusSnapshot>')
    expect(declaration).toContain('readonly pendingInteraction: SessionPendingInteraction | undefined')
    const controller = await readFile(new URL('../node_modules/@deepseek-ai/dsh-api-session-controller/lib/types/client/contract/sessions.d.ts', import.meta.url), 'utf8')
    expect(controller).toContain('binding(id: SessionId): SessionBinding | undefined')
  })
})
