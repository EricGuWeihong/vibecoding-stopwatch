import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error The Node-only development guard is not part of the plugin runtime.
import { assertIsolated } from '../scripts/assert-isolated.mjs'

const fixtures: string[] = []
afterEach(async () => { await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'harness-isolation-'))
  fixtures.push(base)
  const root = join(base, 'checkout', 'companion')
  const home = join(base, 'home')
  const modules = join(home, 'profiles', 'desktop', 'node_modules')
  await mkdir(root, { recursive: true })
  await mkdir(modules, { recursive: true })
  return { base, root, home, modules }
}

describe('read-only Desktop isolation gate', () => {
  it('permits an independent source tree and does not change profile bytes', async () => {
    const { root, home } = await fixture()
    const config = join(home, 'profiles', 'desktop', 'cordis.yml')
    await writeFile(config, 'keep: unchanged\n')
    expect(await assertIsolated(root, home)).toBe(root)
    expect(await readFile(config, 'utf8')).toBe('keep: unchanged\n')
  })

  it('rejects a direct live-profile Junction to the source before any generated output', async () => {
    const { root, home, modules } = await fixture()
    await symlink(root, join(modules, 'dsh-companion'), 'junction')
    await expect(assertIsolated(root, home)).rejects.toThrow(/linked into a DSH profile/)
    await expect(readFile(join(root, 'lib', 'client.js'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a scoped package Junction', async () => {
    const { root, home, modules } = await fixture()
    const scope = join(modules, '@example')
    await mkdir(scope)
    await symlink(root, join(scope, 'companion'), 'junction')
    await expect(assertIsolated(root, home)).rejects.toThrow(/linked into a DSH profile/)
  })

  it('rejects a profile link to an ancestor of the build directory', async () => {
    const { root, home, modules } = await fixture()
    await symlink(join(root, '..'), join(modules, 'checkout'), 'junction')
    await expect(assertIsolated(root, home)).rejects.toThrow(/linked into a DSH profile/)
  })

  it('rejects writing inside DSH_HOME or through external lib/node_modules Junctions', async () => {
    const { base, root, home } = await fixture()
    await expect(assertIsolated(home, home)).rejects.toThrow(/DSH-owned/)
    const external = join(base, 'shared-output')
    await mkdir(external)
    for (const name of ['lib', 'node_modules']) {
      await symlink(external, join(root, name), 'junction')
      await expect(assertIsolated(root, home)).rejects.toThrow(/external|linked/)
      await rm(join(root, name))
    }
  })

  it('does not confuse sibling names with the linked source directory', async () => {
    const { root, home, modules } = await fixture()
    const sibling = `${root}-live`
    await mkdir(sibling)
    await symlink(sibling, join(modules, 'unrelated'), 'junction')
    expect(await assertIsolated(root, home)).toBe(root)
  })
})
