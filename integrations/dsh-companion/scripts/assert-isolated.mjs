import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const normalized = path => process.platform === 'win32' ? path.toLowerCase() : path
function contains(parent, child) {
  const rel = relative(normalized(parent), normalized(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function entries(path) {
  try { return await readdir(path, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

async function canonical(path) {
  try { return await realpath(path) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

export async function assertIsolated(packageRoot, dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  const root = await realpath(packageRoot)
  const home = await canonical(dshHome)
  if (home !== null && contains(home, root)) throw new Error('Refusing writes inside DSH-owned state')
  for (const dir of ['node_modules', 'lib']) {
    const path = join(root, dir)
    const actual = await canonical(path)
    if (actual !== null && !contains(root, actual)) throw new Error(`Refusing external ${dir} link: build is not isolated`)
    if (actual !== null && (await lstat(path)).isSymbolicLink()) throw new Error(`Refusing linked ${dir} output`)
  }
  const profilesPath = join(dshHome, 'profiles')
  for (const profile of await entries(profilesPath)) {
    if (!profile.isDirectory() && !profile.isSymbolicLink()) continue
    const profilePath = join(profilesPath, profile.name)
    const actualProfile = await canonical(profilePath)
    if (actualProfile !== null && (contains(root, actualProfile) || contains(actualProfile, root))) {
      throw new Error('Refusing writes to a Desktop-owned profile checkout')
    }
    // Resolve direct and scoped package links without following dependency trees.
    for (const base of ['node_modules', '.dsh-module-fallback']) {
      const modulePath = join(profilePath, base)
      for (const entry of await entries(modulePath)) {
        const candidate = join(modulePath, entry.name)
        const candidates = [candidate]
        if (entry.name.startsWith('@') && entry.isDirectory()) {
          candidates.push(...(await entries(candidate)).map(child => join(candidate, child.name)))
        }
        for (const path of candidates) {
          const actual = await canonical(path)
          if (actual !== null && (contains(root, actual) || contains(actual, root))) {
            throw new Error('Refusing build/test: this source directory is linked into a DSH profile. Use an isolated checkout.')
          }
        }
      }
    }
  }
  return root
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const root = process.argv[2] ? resolve(process.argv[2]) : resolve(import.meta.dirname, '..')
    await assertIsolated(root)
  } catch (error) {
    process.stderr.write(`Harness isolation guard: ${error.message}\n`)
    process.exitCode = 1
  }
}
