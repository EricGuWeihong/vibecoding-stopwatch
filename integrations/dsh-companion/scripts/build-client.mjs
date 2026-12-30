import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { assertIsolated } from './assert-isolated.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = resolve(import.meta.dirname, '..')
await assertIsolated(root)
const sourcePath = resolve(root, 'src', 'client.ts')
const outputPath = resolve(root, 'lib', 'client.js')
const source = await readFile(sourcePath, 'utf8')
const compiled = ts.transpileModule(source, {
  fileName: sourcePath,
  reportDiagnostics: true,
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    sourceMap: false,
    declaration: false,
  },
})
const errors = (compiled.diagnostics ?? []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
if (errors.length > 0) {
  throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  }))
}
if (/\brequire\s*\(/u.test(compiled.outputText) || /from\s+["']/u.test(compiled.outputText)) {
  throw new Error('DSH client bundle contains unresolved runtime imports')
}

const wrapped = [
  "window.__ModuleLoader__.load({",
  "  id: 'vibecoding-deepseek-harness-companion',",
  "  factory(require) {",
  "    const module = { exports: {} };",
  "    const exports = module.exports;",
  compiled.outputText,
  "    return module.exports;",
  "  },",
  "});",
  "",
].join('\n')

await mkdir(dirname(outputPath), { recursive: true })
await writeFile(outputPath, wrapped, 'utf8')
