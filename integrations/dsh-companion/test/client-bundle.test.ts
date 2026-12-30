import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, it } from 'vitest'

describe('DSH browser client artifact', () => {
  it('uses the DSH module loader and contains no Node runtime imports', async () => {
    const output = await readFile(resolve('lib', 'client.js'), 'utf8')
    assert.match(output, /^window\.__ModuleLoader__\.load\(\{/u)
    assert.match(output, /id: 'vibecoding-deepseek-harness-companion'/u)
    assert.doesNotMatch(output, /node:http|node:crypto|require\s*\(/u)
  })

  it('registers a loadable DSH client module with the expected lifecycle exports', async () => {
    const output = await readFile(resolve('lib', 'client.js'), 'utf8')
    let registration: { id: string; factory: (require: (id: string) => unknown) => unknown } | undefined
    runInNewContext(output, {
      window: {
        __ModuleLoader__: {
          load(value: typeof registration) { registration = value },
        },
      },
      AbortController,
      ArrayBuffer,
      Buffer,
      clearTimeout,
      console,
      Date,
      Error,
      JSON,
      Map,
      Math,
      Promise,
      setTimeout,
      TextDecoder,
      TextEncoder,
      URL,
    })
    assert.equal(registration?.id, 'vibecoding-deepseek-harness-companion')
    const module = registration?.factory(() => { throw new Error('unexpected runtime import') }) as Record<string, unknown>
    assert.equal(typeof module.apply, 'function')
    assert.ok(Array.isArray(module.inject))
    // DSH 0.4: reading ctx.uiSession.sessionStatus requires injecting the associated service key.
    assert.ok((module.inject as string[]).includes('uiSession:sessionStatus'))
  })
})
