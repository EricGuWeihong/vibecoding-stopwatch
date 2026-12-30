import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import test from "node:test";

import { loadPrivateBailianApiKey } from "../src/asr/voice-user-config.ts";
import { createPlatformDeepLinkOpener } from "../src/desktop/codex-deep-link-focus.ts";
import { defaultInputHelperCommand } from "../src/input/active-window-input.ts";
import { main as pairingMain, pairingCliTest } from "../src/pairing/pair-cli.ts";
import { generateBridgeCertificate } from "../src/pairing/tls-certificate.ts";
import { readClaudeTranscriptTitles } from "../src/providers/claude/transcript-titles.ts";
import { ClaudeCliPromptAdapter } from "../src/providers/claude/prompt-adapter.ts";
import { bleHelperFromEnvironment, loadBleHelperConfig } from "../src/runtime/ble-helper-config.ts";
import { atomicPrivateWrite } from "../src/runtime/device-registry.ts";
import { isProtectedSecret, protectSecretForStorage, revealStoredSecret } from "../src/runtime/secret-protection.ts";
import {
  powerShellSystemTool,
  resolveExecutable,
  windowsPowerShellPath,
  windowsPythonLauncher,
  windowsSystemExecutable,
} from "../src/runtime/windows-system-paths.ts";
import { readJsonLines } from "../src/usage/log-spend.ts";

const SOURCE_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-hardening-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

// --- L1: helper integrity ---------------------------------------------------

test("a BLE helper named by the environment must bring its SHA-256", () => {
  const helper = process.platform === "win32" ? "C:\\Tools\\VibeCodingBleHelper.exe" : "/opt/vibe/VibeCodingBleHelper";
  assert.equal(bleHelperFromEnvironment({}), null);
  assert.throws(() => bleHelperFromEnvironment({ VIBECODING_BLE_HELPER: helper }), /requires VIBECODING_BLE_HELPER_SHA256/u);
  assert.throws(() => bleHelperFromEnvironment({ VIBECODING_BLE_HELPER: helper,
    VIBECODING_BLE_HELPER_SHA256: "abc" }), /requires VIBECODING_BLE_HELPER_SHA256/u);
  assert.throws(() => bleHelperFromEnvironment({ VIBECODING_BLE_HELPER: "VibeCodingBleHelper.exe",
    VIBECODING_BLE_HELPER_SHA256: "a".repeat(64) }), /absolute path/u);
  assert.deepEqual(bleHelperFromEnvironment({ VIBECODING_BLE_HELPER: helper,
    VIBECODING_BLE_HELPER_SHA256: "A".repeat(64) }), { executablePath: helper, executableSha256: "a".repeat(64) });
});

test("the Bridge never launches a BLE helper without a pinned hash", async () => {
  const source = await readFile(join(SOURCE_ROOT, "runtime", "start.ts"), "utf8");
  assert.match(source, /bleHelperFromEnvironment\(process\.env\) \?\? await loadBleHelperConfig\(bleConfigPath\)/u);
  assert.match(source, /executableSha256: configuredBle\.executableSha256/u);
  assert.doesNotMatch(source, /executableSha256: configuredBle\?\.executableSha256/u);
});

test("the BLE helper config is accepted only from a file private to this user",
  { skip: process.platform !== "win32" }, async () => {
    await withDirectory(async (directory) => {
      const executable = join(directory, "VibeCodingBleHelper.exe");
      await writeFile(executable, "helper");
      const contents = JSON.stringify({ version: 2, executablePath: executable,
        executableSha256: createHash("sha256").update("helper").digest("hex") });
      const privatePath = join(directory, "ble-helper.json");
      await atomicPrivateWrite(privatePath, contents);
      assert.equal((await loadBleHelperConfig(privatePath))?.executablePath, executable);
      // The same contents in a file other accounts can write to are refused.
      const sharedPath = join(directory, "shared-ble-helper.json");
      await writeFile(sharedPath, contents);
      const icacls = windowsSystemExecutable("icacls.exe");
      const granted = spawnSync(icacls, [sharedPath, "/grant", "*S-1-5-32-545:(M)"], { encoding: "utf8" });
      assert.equal(granted.status, 0, granted.stderr);
      await assert.rejects(loadBleHelperConfig(sharedPath), /not private/u);
    });
  });

test("the helper is re-verified after launch and its Python packages are pinned", async () => {
  const adapter = await readFile(join(SOURCE_ROOT, "transport", "native-ble-adapter.ts"), "utf8");
  const launch = adapter.slice(adapter.indexOf("async #launch()"), adapter.indexOf("get maxFrameBytes()"));
  assert.equal(launch.split("verifyBleHelperExecutable(options.executable, options.executableSha256)").length - 1, 2);
  assert.ok(launch.indexOf("spawn(options.executable") < launch.lastIndexOf("verifyBleHelperExecutable("));
  const requirements = await readFile(new URL("../native/windows/requirements.txt", import.meta.url), "utf8");
  const pins = requirements.split(/\r?\n/u).filter((line) => line && !line.startsWith("#"));
  assert.ok(pins.includes("pywinauto==0.6.9"));
  for (const pin of pins) assert.match(pin, /^[a-z0-9-]+==[0-9][0-9.]*$/u, pin);
});

// --- L2: absolute paths for Windows child processes -------------------------

test("Windows system tools are named by absolute path", () => {
  const environment = { SystemRoot: "C:\\Windows" };
  assert.equal(windowsPowerShellPath(environment), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(windowsSystemExecutable("rundll32.exe", environment), "C:\\Windows\\System32\\rundll32.exe");
  // A hostile or malformed SystemRoot falls back to the standard location.
  assert.equal(windowsPowerShellPath({ SystemRoot: ".\\evil" }),
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.throws(() => windowsSystemExecutable("..\\evil.exe", environment), /Invalid Windows system executable/u);
  assert.equal(powerShellSystemTool("icacls.exe"), "(Join-Path $env:SystemRoot 'System32\\icacls.exe')");
});

test("a per-user tool is resolved from absolute PATH entries only, never the current directory", () => {
  const files = new Set(["C:\\Users\\example\\bin\\claude.exe", "C:\\Tools\\py.exe"]);
  const options = { platform: "win32" as const, exists: (path: string) => files.has(path),
    environment: { SystemRoot: "C:\\Windows", Path: ".;relative\\bin;;\"C:\\Users\\example\\bin\";C:\\Tools" } };
  assert.equal(resolveExecutable("claude", options), "C:\\Users\\example\\bin\\claude.exe");
  // Present only in the current directory or a relative entry: not found, and
  // the result is a path that cannot exist rather than a bare name to search for.
  const missing = resolveExecutable("codex", { ...options, exists: (path) => path === "codex.exe" || path === ".\\codex.exe" });
  assert.equal(missing, "C:\\Windows\\System32\\vibecoding-not-installed\\codex.exe");
  assert.equal(resolveExecutable("C:\\Custom\\claude.exe", options), "C:\\Custom\\claude.exe");
  assert.equal(resolveExecutable("claude", { ...options, platform: "darwin" }), "claude");
  assert.equal(windowsPythonLauncher({ exists: (path) => path === "C:\\Windows\\py.exe",
    environment: { SystemRoot: "C:\\Windows", Path: "" } }), "C:\\Windows\\py.exe");
});

test("the Windows launchers in the Bridge use those absolute paths", async () => {
  assert.match(defaultInputHelperCommand("win32", "C:\\Users\\tester").executable, /^[A-Za-z]:\\.*\\py\.exe$/u);
  const launches: string[] = [];
  await createPlatformDeepLinkOpener("win32", async (executable) => { launches.push(executable); })(
    "codex://threads/01a0000d-0000-7000-8000-00000000000d");
  assert.match(launches[0]!, /\\System32\\rundll32\.exe$/u);
});

test("no Bridge source outside the firmware tools starts a Windows program by bare name", async () => {
  const offenders: string[] = [];
  const bare = /(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|launch)\(\s*"(?:powershell|pwsh|cmd|icacls|reg|where|whoami|rundll32|py|python|taskkill|schtasks|wmic|netsh)(?:\.exe)?"/u;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      // bridge/src/firmware is the firmware build tooling, maintained separately.
      if (entry.isDirectory()) { if (entry.name !== "firmware") await walk(path); continue; }
      if (!entry.name.endsWith(".ts")) continue;
      const source = await readFile(path, "utf8");
      if (bare.test(source) || /&\s+icacls\.exe/u.test(source)) offenders.push(path);
    }
  };
  await walk(SOURCE_ROOT);
  assert.deepEqual(offenders, []);
});

// --- L4: the cloud credential at rest ---------------------------------------

test("on Windows the stored cloud credential is encrypted for the current user",
  { skip: process.platform !== "win32" }, async () => {
    const secret = "sk-example-0123456789abcdef";
    const stored = await protectSecretForStorage(secret);
    assert.equal(isProtectedSecret(stored), true);
    assert.equal(stored.includes(secret), false);
    assert.equal(Buffer.from(stored.slice("dpapi:v1:".length), "base64").includes(Buffer.from(secret)), false);
    assert.equal(await revealStoredSecret(stored), secret);
    // A blob that was altered, or is not one, does not decrypt to anything.
    const tampered = `${stored.slice(0, -8)}AAAAAAA=`;
    await assert.rejects(revealStoredSecret(tampered), /cannot be decrypted/u);
    await assert.rejects(revealStoredSecret("dpapi:v1:not base64!"), /cannot be decrypted/u);
  });

test("a credential stored in plain form by an earlier version is still read", async () => {
  assert.equal(await revealStoredSecret("sk-example-plain"), "sk-example-plain");
  assert.equal(await protectSecretForStorage("sk-example-plain", "darwin"), "sk-example-plain");
  await withDirectory(async (directory) => {
    const path = join(directory, "bailian-api-key");
    await atomicPrivateWrite(path, "sk-example-plain\n");
    assert.equal(await loadPrivateBailianApiKey(path), "sk-example-plain");
  });
});

// --- L5: secrets on the command line ----------------------------------------

test("the pairing code and the Wi-Fi password are refused as command-line arguments", () => {
  for (const argv of [["--code", "123456"], ["--code=123456"], ["--wifi-password", "example-password"],
    ["--update-wifi", "--wifi-ssid", "Example", "--wifi-password=example-password"]]) {
    assert.throws(() => pairingCliTest.parseArguments(argv), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /not accepted on the command line/u);
      // The refusal never repeats the secret it was given.
      assert.equal(error.message.includes("123456"), false);
      assert.equal(error.message.includes("example-password"), false);
      return true;
    }, argv.join(" "));
  }
});

test("secrets for unattended pairing are read from standard input, one per line", async () => {
  const base = pairingCliTest.parseArguments(["--username", "watch", "--secrets-stdin", "--wifi-ssid", "Example"]);
  assert.deepEqual(await pairingCliTest.promptSetup(base, { readStandardInput: async () => "123456\n pass word \n" }),
    { username: "watch", shortCode: "123456", wifiSsid: "Example", wifiPassword: " pass word " });
  const codeOnly = pairingCliTest.parseArguments(["--username", "watch", "--secrets-stdin"]);
  assert.deepEqual(await pairingCliTest.promptSetup(codeOnly, { readStandardInput: async () => "123456" }),
    { username: "watch", shortCode: "123456", wifiSsid: undefined, wifiPassword: undefined });
  await assert.rejects(pairingCliTest.promptSetup(base, { readStandardInput: async () => "123456\n" }),
    /exactly 2 non-empty line/u);
  await assert.rejects(pairingCliTest.promptSetup(codeOnly, { readStandardInput: async () => "1\n2\n" }),
    /exactly 1 non-empty line/u);
  await assert.rejects(pairingCliTest.promptSetup(
    pairingCliTest.parseArguments(["--secrets-stdin"]), { readStandardInput: async () => "123456\n" }),
    /--username is required/u);
  const update = pairingCliTest.parseArguments(["--update-wifi", "--wifi-ssid", "Example", "--secrets-stdin"]);
  assert.deepEqual(await pairingCliTest.promptWifiUpdate(update, { readStandardInput: async () => "pw\r\n" }),
    { wifiSsid: "Example", wifiPassword: "pw" });
});

test("the pairing help explains where secrets are entered", async () => {
  const written: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try { await pairingMain(["--help"]); } finally { process.stdout.write = original; }
  const help = written.join("");
  assert.match(help, /never accepted as command-line arguments/u);
  assert.match(help, /--secrets-stdin/u);
  assert.match(help, /--listen-host/u);
});

// --- L8: bounded reading of local logs --------------------------------------

async function collect(path: string, limits?: Parameters<typeof readJsonLines>[1]): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const value of readJsonLines(path, limits)) values.push(value);
  return values;
}

test("an over-long log line is skipped without being buffered, and the lines around it are read", async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, "rollout.jsonl");
    const long = JSON.stringify({ n: 2, pad: "x".repeat(300_000) });
    await writeFile(path, `{"n":1}\r\n${long}\n{"n":3}\nnot json\n{"n":4}`);
    assert.deepEqual(await collect(path, { maxLineBytes: 64 * 1024 }), [{ n: 1 }, { n: 3 }, { n: 4 }]);
    assert.deepEqual((await collect(path)).map((value) => (value as { n: number }).n), [1, 2, 3, 4]);
  });
});

test("a compressed log is read only up to the decompressed limit", async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, "rollout.jsonl.zst");
    const lines = Array.from({ length: 20_000 }, (_, index) => JSON.stringify({ n: index, pad: "p".repeat(100) }));
    const raw = Buffer.from(`${lines.join("\n")}\n`);
    await writeFile(path, zstdCompressSync(raw));
    assert.equal((await collect(path)).length, 20_000);
    const bounded = await collect(path, { maxFileBytes: 256 * 1024 });
    assert.ok(bounded.length > 0 && bounded.length < 20_000, String(bounded.length));
    assert.ok(bounded.length * 110 <= 256 * 1024 + 110);
    assert.ok(raw.byteLength > 2 * 1024 * 1024);
  });
});

test("a transcript title is found from a fixed-size read of a very large transcript", async () => {
  await withDirectory(async (directory) => {
    const project = join(directory, "project");
    await mkdir(project, { recursive: true });
    const first = JSON.stringify({ type: "user", message: { role: "user", content: "Fix the flaky upload test" } });
    const filler = `${JSON.stringify({ type: "assistant", pad: "z".repeat(1_000) })}\n`;
    await writeFile(join(project, "session-a.jsonl"), `${first}\n${filler.repeat(4_000)}`);
    // The first user line is itself enormous: it is skipped, not read into memory as a title.
    const huge = JSON.stringify({ type: "user", message: { role: "user", content: "y".repeat(400_000) } });
    await writeFile(join(project, "session-b.jsonl"), `${huge}\n${first}\n`);
    // The only user line lies beyond the scanned block.
    await writeFile(join(project, "session-c.jsonl"), `${filler.repeat(600)}${first}\n`);
    const titles = readClaudeTranscriptTitles(directory);
    assert.equal(titles.get("session-a"), "Fix the flaky upload test");
    assert.equal(titles.get("session-b"), "Fix the flaky upload test");
    assert.equal(titles.has("session-c"), false);
  });
  const source = await readFile(join(SOURCE_ROOT, "providers", "claude", "transcript-titles.ts"), "utf8");
  assert.doesNotMatch(source, /readFileSync/u);
});

// --- L11: supply chain and tooling ------------------------------------------

test("the package manager is pinned and the one install script is explicitly denied", async () => {
  const root = new URL("../../", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8")) as { packageManager?: string };
  const lock = await readFile(new URL("pnpm-lock.yaml", root), "utf8");
  assert.match(manifest.packageManager ?? "", /^pnpm@1[01]\.\d+\.\d+$/u);
  assert.match(lock, /^lockfileVersion: '9\.0'/u);
  const workspace = await readFile(new URL("pnpm-workspace.yaml", root), "utf8");
  assert.match(workspace, /^allowBuilds:\r?\n {2}'@serialport\/bindings-cpp': false\r?$/mu);
  assert.doesNotMatch(workspace, /set this to true or false/u);
});

test("the Node locator runs only programs in locations meant to hold Node", async () => {
  const script = await readFile(new URL("../../tools/find-node.sh", import.meta.url), "utf8");
  const code = script.split(/\r?\n/u).filter((line) => !line.trimStart().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /\.app/u);
  assert.doesNotMatch(code, /Applications/u);
  assert.doesNotMatch(code, /\$\(ls\b/u);
  assert.doesNotMatch(code, /in \$pattern|\$pattern\b/u);
  assert.match(code, /"\$HOME"\/\.nvm\/versions\/node\/\*\/bin\/node/u);
});

function posixShell(): string | null {
  if (process.platform !== "win32") return "/bin/sh";
  const git = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe"), ["git"],
    { encoding: "utf8" }).stdout.split(/\r?\n/u)[0]?.trim();
  const candidate = git ? join(dirname(dirname(git)), "bin", "sh.exe") : "";
  return candidate && existsSync(candidate) ? candidate : null;
}

test("the Node locator handles a home directory with spaces and picks the newest version",
  { skip: posixShell() === null }, async () => {
    await withDirectory(async (directory) => {
      const home = join(directory, "home dir");
      const fake = (version: string): string => `#!/bin/sh\necho ${version}\n`;
      for (const [version, reported] of [["v22.1.0", "22.1.0"], ["v24.3.0", "24.3.0"], ["v20.9.0", "20.9.0"]] as const) {
        const bin = join(home, ".nvm", "versions", "node", version, "bin");
        await mkdir(bin, { recursive: true });
        await writeFile(join(bin, "node"), fake(reported), { mode: 0o755 });
      }
      const script = fileURLToPath(new URL("../../tools/find-node.sh", import.meta.url)).replaceAll("\\", "/");
      const run = (environment: Record<string, string>) => spawnSync(posixShell()!, [script], { encoding: "utf8",
        env: { PATH: process.platform === "win32" ? dirname(posixShell()!) + ";" + join(dirname(dirname(posixShell()!)), "usr", "bin") : "/usr/bin:/bin",
          ...environment } });
      const found = run({ HOME: home.replaceAll("\\", "/") });
      assert.equal(found.status, 0, found.stderr);
      assert.match(found.stdout.trim().replaceAll("\\", "/"), /home dir\/\.nvm\/versions\/node\/v24\.3\.0\/bin\/node$/u);
      const none = run({ HOME: join(directory, "empty").replaceAll("\\", "/") });
      if (none.status !== 0) assert.match(none.stderr, /No Node\.js >= 22 found/u);
    });
  });

// --- L12: development dashboard ---------------------------------------------

test("the development dashboard answers only requests addressed to its loopback name", async (t) => {
  const { server, isLocalDashboardHost } = await import("../../tools/development-dashboard/server.mjs") as {
    server: import("node:http").Server; isLocalDashboardHost: (host: unknown, port: number) => boolean };
  assert.equal(server.listening, false, "importing the module must not start the server");
  assert.equal(isLocalDashboardHost("127.0.0.1:9415", 9415), true);
  assert.equal(isLocalDashboardHost("localhost:9415", 9415), true);
  for (const host of ["attacker.example:9415", "127.0.0.1", "127.0.0.1:80", "localhost.attacker.example:9415", undefined]) {
    assert.equal(isLocalDashboardHost(host, 9415), false, String(host));
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const get = (host: string): Promise<number> => new Promise((resolve, reject) => {
    const outgoing = httpRequest({ host: "127.0.0.1", port, path: "/favicon.ico", method: "GET",
      headers: { host }, agent: false }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    outgoing.once("error", reject);
    outgoing.end();
  });
  assert.equal(await get(`127.0.0.1:${port}`), 204);
  assert.equal(await get(`localhost:${port}`), 204);
  assert.equal(await get(`attacker.example:${port}`), 421);
  assert.equal(await get("127.0.0.1:1"), 421);
});

// --- L14 and the certificate ------------------------------------------------

test("the headless Claude adapter refuses a session id that could be read as an option", async () => {
  const adapter = new ClaudeCliPromptAdapter({ executable: "claude", runner: async () => "dispatch" });
  assert.equal(await adapter.submitText("123e4567-e89b-42d3-a456-426614174000", "hi"), "dispatch");
  for (const sessionId of ["--dangerously-skip-permissions", "-p", "session", "123e4567-e89b-42d3-a456-426614174000 --x", ""]) {
    await assert.rejects(adapter.submitText(sessionId, "hi"), /Invalid Claude sessionId/u, sessionId);
  }
});

test("a newly generated Bridge certificate does not carry the computer name in its subject", () => {
  const generated = generateBridgeCertificate("example-pc", ["vibecoding-example-pc.local", "localhost"]);
  const certificate = new X509Certificate(generated.certificatePem);
  assert.equal(certificate.subject, "CN=VibeCoding Bridge");
  assert.equal(certificate.issuer, "CN=VibeCoding Bridge");
  assert.equal(certificate.subject.includes("example-pc"), false);
  // The name the Watch verifies is unchanged.
  assert.equal(certificate.checkHost("localhost"), "localhost");
});
