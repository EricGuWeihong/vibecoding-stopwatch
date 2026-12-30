import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { selectListenHost } from "../src/pairing/pair-cli.ts";
import { generateBridgeCertificate } from "../src/pairing/tls-certificate.ts";
import { createBridgeEnvelope, encodeBridgeEnvelope } from "../src/protocol/bridge-envelope.ts";
import { renderAutostartArtifact } from "../src/runtime/autostart.ts";
import { describeVoiceCancel, focusErrorCode } from "../src/runtime/bridge-runtime.ts";
import { createThrottledLog, logEnum, logText } from "../src/runtime/log-text.ts";
import { RotatingLogFile } from "../src/runtime/rotating-log.ts";
import { isWildcardListenHost, loadBridgeRuntimeConfig, parseListenHost } from "../src/runtime/runtime-config.ts";
import { bridgeStartTest } from "../src/runtime/start.ts";
import { WatchExchangeRejection, WatchExchangeService } from "../src/service/watch-exchange-service.ts";
import { AuthFailureLimiter, normaliseRemoteAddress } from "../src/transport/auth-failure-limiter.ts";
import { HttpsWatchServer } from "../src/transport/https-watch-server.ts";

const KEY = new Uint8Array(32).fill(7);
const SESSION = "watch-session-a";

function hello(sequence: number, key: Uint8Array = KEY): Uint8Array {
  return encodeBridgeEnvelope(createBridgeEnvelope({
    messageType: "hello", requestId: `req-${sequence}`, sessionId: SESSION, sequence, leaseEpoch: 11,
    // Protocol 2: hello carries the Watch's nonce; hello itself is not time-checked.
    timestamp: "2026-08-14T13:00:00.000Z", payload: { watchNonce: "AAECAwQFBgcICQoLDA0ODw" },
  }, key));
}

test("the listen address may be any IP literal, and the earlier wildcard values still work", () => {
  for (const host of ["127.0.0.1", "::1", "0.0.0.0", "::", "192.0.2.10", "fd00::10", "2001:db8::1"]) {
    assert.equal(parseListenHost(host), host);
  }
  assert.equal(parseListenHost(undefined), "127.0.0.1");
  for (const host of ["bridge.local", "localhost", "", "192.0.2", "192.0.2.10:9443", "[::1]", "fe80::1%eth0",
    "192.0.2.10\n", " 192.0.2.10"]) {
    assert.throws(() => parseListenHost(host), /LISTEN_HOST/u, JSON.stringify(host));
  }
  assert.equal(isWildcardListenHost("::"), true);
  assert.equal(isWildcardListenHost("192.0.2.10"), false);
});

test("a runtime configuration written by an earlier version, listening on ::, still loads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-listen-"));
  try {
    const identity = generateBridgeCertificate("example-pc", ["localhost"]);
    const { atomicPrivateWrite } = await import("../src/runtime/device-registry.ts");
    await atomicPrivateWrite(join(directory, "key.pem"), identity.privateKeyPem);
    await writeFile(join(directory, "cert.pem"), identity.certificatePem);
    for (const listenHost of ["::", "192.0.2.10"]) {
      const config = await loadBridgeRuntimeConfig({
        VIBECODING_HOST_ID: "example-pc", VIBECODING_LISTEN_HOST: listenHost, VIBECODING_PORT: "9443",
        VIBECODING_TLS_KEY: join(directory, "key.pem"), VIBECODING_TLS_CERT: join(directory, "cert.pem"),
        VIBECODING_DEVICE_REGISTRY: join(directory, "devices.json"),
      });
      assert.equal(config.listenHost, listenHost);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const lan = (...addresses: string[]) => ({
  lo: [{ address: "127.0.0.1", family: "IPv4" as const, internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00", cidr: "127.0.0.1/8" }],
  lan0: addresses.map((address) => ({ address, family: "IPv4" as const, internal: false,
    netmask: "255.255.255.0", mac: "02:00:00:00:00:01", cidr: `${address}/24` })),
});

test("pairing keeps an existing listen address and otherwise prefers this computer's one LAN address", () => {
  const select = (input: Partial<Parameters<typeof selectListenHost>[0]>) => selectListenHost({
    bridgeHost: "vibecoding-example-pc.local", platform: "win32", interfaces: lan("192.0.2.10"), ...input }).host;
  // An earlier configuration is never changed behind the user's back.
  assert.equal(select({ existing: "::" }), "::");
  assert.equal(select({ existing: "::", explicit: "192.0.2.10" }), "192.0.2.10");
  assert.equal(select({}), "192.0.2.10");
  assert.equal(select({ explicit: "::" }), "::");
  // Several addresses, none, or macOS (whose .local name also resolves to IPv6): every interface.
  assert.equal(select({ interfaces: lan("192.0.2.10", "198.51.100.7") }), "::");
  assert.equal(select({ interfaces: lan() }), "::");
  assert.equal(select({ platform: "darwin" }), "::");
  assert.equal(select({ platform: "darwin", bridgeHost: "192.0.2.10" }), "192.0.2.10");
  assert.throws(() => select({ explicit: "bridge.local" }), /LISTEN_HOST/u);
});

test("the failure limiter spends one token per failure, refills over time and forgives on success", () => {
  let now = 0;
  const limiter = new AuthFailureLimiter({ capacity: 3, refillIntervalMs: 1_000, now: () => now });
  assert.equal(limiter.blocked("192.0.2.5"), false);
  for (let index = 0; index < 3; index += 1) limiter.recordFailure("192.0.2.5");
  assert.equal(limiter.blocked("192.0.2.5"), true);
  assert.equal(limiter.retryAfterSeconds("192.0.2.5"), 1);
  // Another address is unaffected, and the mapped form is the same address.
  assert.equal(limiter.blocked("192.0.2.6"), false);
  assert.equal(limiter.blocked("::ffff:192.0.2.5"), true);
  assert.equal(normaliseRemoteAddress("::FFFF:192.0.2.5"), "192.0.2.5");
  now += 1_000;
  assert.equal(limiter.blocked("192.0.2.5"), false);
  limiter.recordFailure("192.0.2.5");
  assert.equal(limiter.blocked("192.0.2.5"), true);
  limiter.recordSuccess("192.0.2.5");
  assert.equal(limiter.blocked("192.0.2.5"), false);
  now += 60_000;
  assert.equal(limiter.blocked("192.0.2.5"), false);
  assert.equal(limiter.trackedAddresses, 0);
});

test("the failure limiter remembers a bounded number of addresses", () => {
  const limiter = new AuthFailureLimiter({ capacity: 2, maxTrackedAddresses: 4, now: () => 0 });
  for (let index = 0; index < 100; index += 1) limiter.recordFailure(`192.0.2.${index}`);
  assert.equal(limiter.trackedAddresses, 4);
});

interface Reply { readonly status: number; readonly headers: Record<string, string | string[] | undefined> }

function post(port: number, body: Uint8Array | string, path = "/v1/watch/exchange"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest({ host: "127.0.0.1", port, path, method: "POST", rejectUnauthorized: false,
      agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (response) => { response.resume(); response.once("end", () =>
        resolve({ status: response.statusCode ?? 0, headers: response.headers })); });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

test("the HTTPS server answers repeated unauthenticated requests with 429 and recovers", async (t) => {
  const identity = generateBridgeCertificate("example-pc", ["localhost"]);
  let now = 0;
  const served: number[] = [];
  const server = new HttpsWatchServer({
    tls: { key: identity.privateKeyPem, cert: identity.certificatePem, minVersion: "TLSv1.2" },
    exchangeService: new WatchExchangeService({
      resolveAuthKey: (sessionId) => sessionId === SESSION ? KEY : null,
      loadSnapshot: () => { throw new Error("unused"); },
    }),
    authFailureLimit: { capacity: 3, refillIntervalMs: 1_000, now: () => now },
    onExchangeServed: ({ statusCode }) => served.push(statusCode),
  });
  const internal = server as unknown as { listen(port: number, host?: string): Promise<void> };
  // Port 0 is not accepted by listen(); pick a free unprivileged port instead.
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  await internal.listen(port, "127.0.0.1");
  t.after(() => server.close());

  assert.equal((await post(port, hello(1))).status, 200);
  // Three failures of different kinds: a wrong key, a body that is not an envelope, a wrong path.
  assert.equal((await post(port, hello(2, new Uint8Array(32).fill(9)))).status, 401);
  assert.equal((await post(port, "{not-an-envelope")).status, 401);
  assert.equal((await post(port, "{}", "/admin")).status, 404);
  const limited = await post(port, hello(3));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["retry-after"], "1");
  assert.equal(limited.headers.connection, "close");
  // Even a correctly signed request waits out the limit, then succeeds and clears it.
  now += 1_000;
  assert.equal((await post(port, hello(4))).status, 200);
  assert.equal((await post(port, hello(5, new Uint8Array(32).fill(9)))).status, 401);
  assert.equal((await post(port, hello(6))).status, 200);
  assert.ok(served.includes(429));
});

test("an internal failure while serving a request does not count against the peer's limit", async (t) => {
  const identity = generateBridgeCertificate("example-pc", ["localhost"]);
  let internalFailure = true;
  const server = new HttpsWatchServer({
    tls: { key: identity.privateKeyPem, cert: identity.certificatePem, minVersion: "TLSv1.2" },
    exchangeService: {
      exchange: async () => {
        if (internalFailure) throw new Error("snapshot source failed");
        throw new WatchExchangeRejection("authentication_failed", "bad tag");
      },
    } as unknown as WatchExchangeService,
    authFailureLimit: { capacity: 1, refillIntervalMs: 60_000, now: () => 0 },
  });
  const internal = server as unknown as { listen(port: number, host?: string): Promise<void> };
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  await internal.listen(port, "127.0.0.1");
  t.after(() => server.close());

  // Repeated internal failures answer 401 but never exhaust the single token.
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await post(port, hello(attempt + 1))).status, 401);
  // A rejection attributable to the peer does spend it.
  internalFailure = false;
  assert.equal((await post(port, hello(10))).status, 401);
  assert.equal((await post(port, hello(11))).status, 429);
});

test("the HTTPS server bounds connections, slow requests and handshakes", async () => {
  const identity = generateBridgeCertificate("example-pc", ["localhost"]);
  const server = new HttpsWatchServer({
    tls: { key: identity.privateKeyPem, cert: identity.certificatePem },
    exchangeService: new WatchExchangeService({
      resolveAuthKey: () => null, loadSnapshot: () => { throw new Error("unused"); } }),
  });
  const source = await readFile(new URL("../src/transport/https-watch-server.ts", import.meta.url), "utf8");
  assert.match(source, /maxConnections = options\.maxConnections \?\? 32/u);
  assert.match(source, /requestTimeout = options\.requestTimeoutMs \?\? 60_000/u);
  assert.match(source, /headersTimeout = options\.headersTimeoutMs \?\? 35_000/u);
  assert.match(source, /handshakeTimeout: options\.handshakeTimeoutMs \?\? 10_000/u);
  await server.close();
});

test("log text renders control characters visibly and bounds its length", () => {
  assert.equal(logText("ok\r\nVibeCoding forged line\u001b[2J"), "ok\\u000d\\u000aVibeCoding forged line\\u001b[2J");
  assert.equal(logText("a\u2028b\u202ec"), "a\\u2028b\\u202ec");
  assert.equal(logText("x".repeat(300), 10), `${"x".repeat(10)}...`);
  assert.equal(logText(42), "42");
  assert.equal(logEnum("user", ["user", "timeout"]), "user");
  assert.equal(logEnum("user\nforged", ["user", "timeout"]), "invalid");
  assert.equal(logEnum(undefined, ["user"]), "invalid");
});

test("a voice.cancel log line carries only enumerated words and bounded numbers", () => {
  assert.equal(describeVoiceCancel("voice.cancel",
    { reason: "timeout", deviceCaptureStatus: 3, deviceCapturedBytes: 7228 }),
    " reason=timeout captureStatus=3 capturedBytes=7228");
  assert.equal(describeVoiceCancel("voice.cancel",
    { reason: "user\r\nVibeCoding Voice forged", deviceCaptureStatus: "ok\nforged", deviceCapturedBytes: -1 }),
    " reason=invalid captureStatus=invalid capturedBytes=invalid");
  assert.equal(describeVoiceCancel("voice.cancel", { reason: { toString: () => "x\ny" } }), " reason=invalid");
  assert.equal(describeVoiceCancel("voice.start", { reason: "user" }), "");
  assert.equal(describeVoiceCancel("voice.cancel", "user"), "");
});

test("a desktop focus failure is logged by its code only, never by a message that may name a window", () => {
  assert.equal(focusErrorCode(Object.assign(new Error("SetForegroundWindow refused: Secret plan - DSH"),
    { code: "activation_refused" })), "activation_refused");
  assert.equal(focusErrorCode(new Error("Window 'Secret plan' not found")), "unknown");
  assert.equal(focusErrorCode(Object.assign(new Error("x"), { code: "Secret plan\nforged" })), "unknown");
  assert.equal(focusErrorCode(null), "unknown");
});

test("an unauthenticated rejection is logged by reason only, never with the parser's message", async () => {
  const source = await readFile(new URL("../src/runtime/bridge-runtime.ts", import.meta.url), "utf8");
  const start = source.indexOf("onExchangeRejected:");
  const body = source.slice(start, source.indexOf("},", start));
  assert.match(body, /\(\{ reason \}\)/u);
  assert.doesNotMatch(body, /detail \?/u);
  assert.match(body, /logEnum\(reason, EXCHANGE_REJECTION_REASONS\)/u);
});

test("a throttled log writes a burst, counts the rest and reports the count afterwards", () => {
  let now = 0;
  const lines: string[] = [];
  const log = createThrottledLog((line) => lines.push(line), "Watch exchange rejections",
    { burst: 2, windowMs: 1_000, now: () => now });
  for (let index = 0; index < 50; index += 1) log(`line ${index}\n`);
  assert.deepEqual(lines, ["line 0\n", "line 1\n"]);
  now += 1_000;
  log("later\n");
  assert.deepEqual(lines.slice(2), ["VibeCoding Watch exchange rejections: 48 further line(s) not logged\n", "later\n"]);
});

test("the rotating log keeps at most the configured number of bounded files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-log-"));
  try {
    const path = join(directory, "bridge.log");
    const log = new RotatingLogFile(path, { maxBytes: 1_024, files: 3 });
    const line = `${"x".repeat(99)}\n`;
    for (let index = 0; index < 100; index += 1) log.write(line);
    log.close();
    const names = (await readdir(directory)).sort();
    assert.deepEqual(names, ["bridge.log", "bridge.log.1", "bridge.log.2"]);
    for (const name of names) assert.ok((await stat(join(directory, name))).size <= 1_024, name);
    // The newest lines are the ones kept.
    assert.match(await readFile(path, "utf8"), /^(?:x{99}\n)+$/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a log left over-size by an earlier version is rotated before it is appended to", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-log-"));
  try {
    const path = join(directory, "bridge.log");
    await writeFile(path, "o".repeat(5_000));
    const log = new RotatingLogFile(path, { maxBytes: 1_024, files: 3 });
    log.write("fresh\n");
    log.close();
    assert.equal(await readFile(path, "utf8"), "fresh\n");
    assert.equal((await stat(join(directory, "bridge.log.1"))).size, 5_000);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("autostart hands the log file to the Bridge instead of appending with a shell redirect", () => {
  const windows = renderAutostartArtifact({ targetPlatform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { APPDATA: "C:\\Users\\tester\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
    nodeExecutable: "C:\\Program Files\\nodejs\\node.exe", bridgeEntry: "C:\\Vibe Coding\\start.ts" });
  assert.match(windows.contents, /--log-file "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\bridge\.log" >NUL 2>&1/u);
  assert.doesNotMatch(windows.contents, />>/u);
  const mac = renderAutostartArtifact({ targetPlatform: "darwin", homeDirectory: "/Users/tester", environment: {},
    nodeExecutable: "/usr/local/bin/node", bridgeEntry: "/opt/vibe/start.ts" });
  assert.match(mac.contents, /<string>--log-file<\/string><string>\/Users\/tester\/Library\/Application Support\/VibeCoding\/bridge\.log<\/string>/u);
  assert.match(mac.contents, /<key>StandardOutPath<\/key><string>\/dev\/null<\/string>/u);
});

test("bridge:start accepts --log-file alongside --config and nothing else", () => {
  assert.deepEqual(bridgeStartTest.startArguments([]), { configPath: null, logFile: null });
  const parsed = bridgeStartTest.startArguments(["--log-file", "./bridge.log", "--config", "./runtime.json"]);
  assert.match(parsed.logFile ?? "", /bridge\.log$/u);
  assert.match(parsed.configPath ?? "", /runtime\.json$/u);
  assert.throws(() => bridgeStartTest.startArguments(["--log-file"]), /Usage/u);
  assert.throws(() => bridgeStartTest.startArguments(["--log-file", "a", "--log-file", "b"]), /Usage/u);
  assert.throws(() => bridgeStartTest.startArguments(["--verbose", "1"]), /Usage/u);
});
