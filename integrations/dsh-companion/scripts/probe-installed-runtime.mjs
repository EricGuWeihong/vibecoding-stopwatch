// Read-only shape probe: loads this plugin's built host and client entries inside the
// INSTALLED DSH Desktop runtime (its Electron as Node) and checks them against the
// installed Cordis and the shipped approval/question classes.
//
// It never connects to a running DSH, never reads or writes the profile (~/.dsh), and
// never installs anything. The only socket it opens is an ephemeral 127.0.0.1:0 listener
// of the companion's own HTTP server, closed before exit.
//
// Run (PowerShell; build first with `pnpm.cmd run build`):
//   $env:ELECTRON_RUN_AS_NODE=1
//   & "$env:LOCALAPPDATA\Programs\DeepSeek Harness\DeepSeek Harness.exe" scripts/probe-installed-runtime.mjs
// Exit code 0 = every probe passed; 1 = at least one failed (each line says which).
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const installDir = process.env.DSH_DESKTOP_DIR ?? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness')
const scope = join(installDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai')
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
let failures = 0

function report(name, ok, detail = '') {
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`)
}

async function probe(name, run) {
  try { const detail = await run(); report(name, true, detail ?? '') } catch (error) { report(name, false, error?.stack ?? String(error)) }
}

function assert(condition, message) { if (!condition) throw new Error(message) }

// The Bridge side of the companion's challenge-response (see README
// "Authentication"), just enough for one authenticated GET.
async function authenticatedGet(base, token, path) {
  const key = createHmac('sha256', token).update('vibecoding-dsh-companion auth-key v1').digest()
  const mac = (fields) => createHmac('sha256', key).update(fields.join('\n'), 'utf8').digest('base64url')
  const clientNonce = randomBytes(32).toString('base64url')
  const offered = await (await fetch(`${base}/v1/auth/challenge`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ protocolVersion: '2', clientNonce }) })).json()
  const proof = mac(['request v1', offered.challengeId, clientNonce, offered.serverNonce, 'GET', path,
    createHash('sha256').update('').digest('hex')])
  return fetch(`${base}${path}`, { headers: { authorization: `VibeCoding-HMAC-SHA256 challenge=${offered.challengeId}, proof=${proof}` } })
}

function balancedFrom(source, marker) {
  const start = source.indexOf(marker)
  if (start < 0) return undefined
  let depth = 0
  for (let index = source.indexOf('{', start); index >= 0 && index < source.length; index++) {
    if (source[index] === '{') depth++
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1)
  }
  return undefined
}

const shipped = (pkg, file) => readFileSync(join(scope, pkg, file), 'utf8')
const runtime = JSON.parse(shipped('dsh', 'package.json')).version
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
console.log(`DSH ${runtime} (Electron ${process.versions.electron ?? 'none - not the DSH runtime'}), plugin ${manifest.name}@${manifest.version}, engines.dsh ${manifest.engines.dsh}`)

// Client entry: the browser bundle registers through window.__ModuleLoader__.load({ id, factory }).
let client
let clientRealm
await probe('client entry registers with the DSH module loader', () => {
  let registration
  clientRealm = {
    window: { __ModuleLoader__: { load(value) { registration = value } } },
    AbortController, Buffer, clearTimeout, setTimeout, console, Date, Error, JSON, Map, Math, Promise, Set,
    TextDecoder, TextEncoder, URL, WeakSet, Symbol, Object, Array, Number, String, Reflect,
  }
  runInNewContext(readFileSync(join(root, 'lib', 'client.js'), 'utf8'), clientRealm)
  assert(registration?.id === manifest.name, `module id ${registration?.id}`)
  assert(typeof registration.factory === 'function', 'factory missing')
  client = registration.factory(() => { throw new Error('unexpected runtime import') })
  assert(typeof client.apply === 'function' && Array.isArray(client.inject), 'apply/inject missing')
  return `inject=${JSON.stringify(client.inject)}`
})

// Host entry: Node ESM, imports only node builtins and ws.
await probe('host entry loads and reads the running version from profileContext.installAnchor', async () => {
  const host = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  assert(host.name === manifest.name && typeof host.apply === 'function', 'name/apply')
  const anchor = join(scope, 'dsh', 'package.json')
  const version = host.readRuntimeVersion({ get: name => name === 'profileContext' ? { installAnchor: anchor } : undefined })
  assert(version === runtime, `readRuntimeVersion=${version}`)
  // A throwaway token for this listener only; nothing is read from or written to disk.
  const token = randomBytes(32).toString('base64url')
  const server = host.createCompanionServer({ port: 0, token, maxRequestBytes: 16_384, maxDraftChars: 8_192,
    replayTtlMs: 60_000, maxReplayEntries: 16, transport: host.createHostToClientTransport(), runtimeVersion: version })
  const address = await server.listen()
  try {
    const response = await authenticatedGet(`http://${address.host}:${address.port}`, token, host.HEALTH_PATH)
    const health = await response.json()
    assert(health.runtimeVersion === runtime && health.baselineRuntime === host.BASELINE_RUNTIME, JSON.stringify(health))
    return `health runtimeVersion=${health.runtimeVersion} baselineRuntime=${health.baselineRuntime}`
  } finally { await server.close() }
})

// Installed Cordis: the associated service key and the proxy path mark-read uses.
await probe('installed Cordis serves ctx.uiSession.sessionStatus only with the uiSession:sessionStatus inject', async () => {
  assert(client, 'client entry did not load')
  const { Context, Service } = await import(pathToFileURL(join(scope, 'cordis', 'lib', 'index.js')).href)
  const marks = []
  class FakeUiSession extends Service { constructor(ctx) { super(ctx, 'uiSession') } }
  class FakeStatus extends Service {
    statuses = new Map([[SESSION, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }]])
    reading = { mark: async (sessionId, unread) => { marks.push([sessionId, unread]) } }
    readingReady = { getSnapshot: () => true, subscribe: () => () => {} }
    constructor(ctx) { super(ctx, 'uiSession:sessionStatus') }
    getSnapshot = () => this.statuses
    subscribe = () => () => {}
    async mark(sessionId, unread) { await this.reading.mark(sessionId, unread) }
  }
  const ctx = new Context()
  ctx.plugin(FakeUiSession)
  ctx.plugin(FakeStatus)
  const outcome = {}
  const settled = new Promise((resolve) => {
    ctx.plugin({ name: 'probe-with-inject', inject: client.inject.filter(name => name.startsWith('uiSession')), apply: (child) => {
      outcome.capability = client.markReadCapability(child.uiSession)
      client.markCompletionRead(child.uiSession, SESSION).then((value) => { outcome.mark = value; resolve() }, resolve)
    } })
    setTimeout(resolve, 3_000)
  })
  const denied = new Promise((resolve) => {
    ctx.plugin({ name: 'probe-without-inject', inject: ['uiSession'], apply: (child) => {
      try { void child.uiSession.sessionStatus.getSnapshot(); outcome.denied = 'read allowed' } catch (error) { outcome.denied = String(error?.message ?? error) }
      resolve()
    } })
    setTimeout(resolve, 3_000)
  })
  await Promise.all([settled, denied])
  assert(outcome.capability === 'ok', `markReadCapability=${outcome.capability}`)
  assert(outcome.mark === 'cleared' && marks.length === 1 && marks[0][1] === false, `mark=${outcome.mark} marks=${JSON.stringify(marks)}`)
  assert(outcome.denied !== 'read allowed', 'Cordis allowed sessionStatus without the inject key')
  return `with inject: capability=ok, mark=cleared; without: "${outcome.denied}"`
})

// Shipped pending values against this build's shape guards.
await probe('shipped PendingApproval passes approvalShapeKnown', () => {
  const source = shipped('dsh-client-ui-approval', 'lib/client.js')
  const declaration = balancedFrom(source, 'var PendingApproval=class{')
  const settle = balancedFrom(source, 'function settlePendingComposer(')
  assert(declaration && settle, 'EXTRACTION_FAILED')
  const PendingApproval = runInNewContext(`let nextApprovalKey = 0; ${settle}; ${declaration}; PendingApproval`, { Promise, Error, Symbol })
  const pending = new PendingApproval(SESSION, { toolName: 'shell', callId: 'call-1', reason: 'probe' })
  assert(client.approvalShapeKnown(pending), `own keys ${Object.keys(pending)}`)
  return `own keys ${Object.keys(pending).join(',')}`
})

await probe('shipped PendingQuestion passes questionShapeKnown', () => {
  const source = shipped('dsh-client-ui-user-questions', 'lib/client.js')
  const start = source.indexOf('function settlePendingComposer(')
  const declaration = balancedFrom(source, 'var PendingQuestion=class PendingQuestion{')
  assert(start >= 0 && declaration, 'EXTRACTION_FAILED')
  const end = source.indexOf(declaration) + declaration.length
  const PendingQuestion = runInNewContext(`${source.slice(start, end)}; PendingQuestion`,
    { Promise, Error, Array, Uint8Array, Symbol, Set, Map, Date, Math, setInterval, clearInterval, globalThis: { crypto } })
  const pending = new PendingQuestion(SESSION, [{ id: 'q', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }], 'call_1')
  assert(client.questionShapeKnown(pending), `own keys ${Object.keys(pending)}`)
  return `own keys ${Object.keys(pending).join(',')}`
})

await probe('shipped session-status and composer code carry the names the adapter uses', () => {
  const status = shipped('dsh-client-ui-session-status', 'lib/client.js')
  assert(status.includes('super(ctx,`uiSession:sessionStatus`)'), 'service key')
  assert(/async mark\(sessionId,unread\)\{await this\.reading\.mark\(sessionId,unread\)\}/u.test(status), 'mark(sessionId, unread)')
  const conversation = shipped('dsh-client-ui-conversation', 'lib/client.js')
  assert(conversation.includes('ctx.uiSession.provide({hooks:[`conversation`,`input`],props:[`inputActions`]'), 'composer source roster')
  return 'uiSession:sessionStatus, mark(), hooks.input, props.inputActions present'
})

// DSH 0.4 hands every Client apply a synced-configuration Proxy whose fields read as reference objects.
await probe('client config resolves port/token from the bootstrap global under the shipped synced-config Proxy', () => {
  assert(client, 'client entry did not load')
  const source = shipped('dsh-client-modules', 'lib/client.js')
  const start = source.indexOf('function notifySubscribers(')
  const declaration = balancedFrom(source, 'var SyncedConfigEntry=class{')
  assert(start >= 0 && declaration, 'EXTRACTION_FAILED')
  const end = source.indexOf(declaration) + declaration.length
  const SyncedConfigEntry = runInNewContext(`${source.slice(start, end)}; SyncedConfigEntry`,
    { structuredClone, Proxy, Object, Set, Map, Reflect, Array, console })
  const activation = new SyncedConfigEntry({}).activate()
  // The bundle reads the bootstrap from its own global object (the vm context).
  clientRealm.__VIBECODING_DSH_COMPANION__ = { port: 27971, rendererToken: 't'.repeat(43), bootId: 'probe' }
  try {
    const resolved = client.resolveClientConfig(activation)
    assert(resolved.port === 27971 && resolved.rendererToken === 't'.repeat(43) && resolved.bootId === 'probe',
      `resolved port=${typeof resolved.port} token=${typeof resolved.rendererToken}`)
  } finally { delete clientRealm.__VIBECODING_DSH_COMPANION__ }
  return 'port=27971, token=<string>, bootId from bootstrap'
})

console.log(failures === 0 ? 'ALL PROBES PASSED' : `${failures} PROBE(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
