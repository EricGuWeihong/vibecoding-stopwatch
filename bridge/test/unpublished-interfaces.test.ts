import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import test from "node:test";

import { ActiveWindowInput } from "../src/input/active-window-input.ts";
import {
  discoverClaudeAccountUsage,
  renewViaClaudeCode,
} from "../src/providers/claude/account-usage.ts";
import { DesktopIpcClient } from "../src/providers/codex/desktop-ipc-client.ts";
import {
  createCodexDesktopServerVerifier,
  isTrustedCodexDesktopImage,
} from "../src/providers/codex/desktop-ipc-server-identity.ts";
import { CLAUDE_OAUTH_USAGE_FLAG, CODEX_DESKTOP_IPC_FLAG, featureEnabled } from "../src/runtime/feature-flags.ts";

test("unpublished-interface features are on only for an explicit affirmative", () => {
  assert.equal(CODEX_DESKTOP_IPC_FLAG, "VIBECODING_ENABLE_CODEX_DESKTOP_IPC");
  assert.equal(CLAUDE_OAUTH_USAGE_FLAG, "VIBECODING_ENABLE_CLAUDE_OAUTH_USAGE");
  for (const value of ["1", "true", "ON", " yes "]) {
    assert.equal(featureEnabled("X", { X: value }), true, value);
  }
  for (const value of [undefined, "", "0", "false", "off", "no", "maybe", "2"]) {
    assert.equal(featureEnabled("X", { X: value }), false, String(value));
  }
});

test("with the switch off the Claude grant is not read and nothing is reported", async () => {
  const degraded: string[] = [];
  const projection = await discoverClaudeAccountUsage({
    oauthUsageEnabled: false,
    readAuthStatus: async () => ({ loggedIn: true, authMethod: "oauth", apiProvider: "firstParty" }),
    readToken: async () => { throw new Error("the stored grant must not be read"); },
    fetchUsage: async () => { throw new Error("the endpoint must not be called"); },
    renewToken: async () => { throw new Error("the CLI must not be started"); },
    onDegraded: (reason) => degraded.push(reason),
  });
  assert.deepEqual(degraded, []);
  assert.equal(projection.left.mode, "unavailable");
  assert.equal(projection.right.mode, "unavailable");
});

test("the switch is read from the environment and is off by default", async () => {
  const previous = process.env[CLAUDE_OAUTH_USAGE_FLAG];
  delete process.env[CLAUDE_OAUTH_USAGE_FLAG];
  try {
    let read = 0;
    const options = {
      readAuthStatus: async () => ({ loggedIn: true, authMethod: "oauth", apiProvider: "firstParty" }),
      readToken: async () => { read += 1; return { accessToken: "t".repeat(40), expiresAt: null, source: "file" as const }; },
      fetchUsage: async () => ({ fiveHour: { utilization: 0.25, resetsAt: null }, sevenDay: null, sevenDayOpus: null }),
    };
    assert.equal((await discoverClaudeAccountUsage(options)).left.mode, "unavailable");
    assert.equal(read, 0);
    process.env[CLAUDE_OAUTH_USAGE_FLAG] = "1";
    assert.equal((await discoverClaudeAccountUsage(options)).left.mode, "remaining");
    assert.equal(read, 1);
  } finally {
    if (previous === undefined) delete process.env[CLAUDE_OAUTH_USAGE_FLAG];
    else process.env[CLAUDE_OAUTH_USAGE_FLAG] = previous;
  }
});

test("the Claude renewal prompt runs in an empty temporary directory that is removed afterwards", async () => {
  let seen = "";
  let entries: string[] = ["unset"];
  await renewViaClaudeCode("claude", async (executable, args, cwd) => {
    assert.equal(executable, "claude");
    assert.deepEqual(args, ["-p", "ok"]);
    seen = cwd;
    entries = await readdir(cwd);
  });
  assert.match(seen, /vibecoding-claude-renew-/u);
  assert.notEqual(seen, process.cwd());
  assert.deepEqual(entries, []);
  await assert.rejects(readdir(seen), /ENOENT/u);
  // Removed even when the CLI fails.
  let failedIn = "";
  await assert.rejects(renewViaClaudeCode("claude", async (_executable, _args, cwd) => {
    failedIn = cwd;
    throw new Error("cli failed");
  }), /cli failed/u);
  await assert.rejects(readdir(failedIn), /ENOENT/u);
});

test("only an executable inside a Codex installation directory is a trusted pipe server", () => {
  const environment = { ProgramFiles: "C:\\Program Files" };
  const packaged = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1.2.0_x64__0123456789abc\\app\\ChatGPT.exe";
  assert.equal(isTrustedCodexDesktopImage(packaged, environment), true);
  assert.equal(isTrustedCodexDesktopImage(packaged.replace("ChatGPT.exe", "Codex.exe"), environment), true);
  for (const image of [
    "C:\\Users\\example\\AppData\\Local\\Temp\\ChatGPT.exe",
    "C:\\Program Files\\WindowsApps\\Contoso.Tool_1.0.0.0_x64__0123456789abc\\ChatGPT.exe",
    "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1.2.0_x64__0123456789abc\\app\\node.exe",
    "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1.2.0_x64__0123456789abc\\..\\..\\evil\\ChatGPT.exe",
    "C:\\Program Files\\WindowsAppsEvil\\OpenAI.Codex_26.1.2.0_x64__0123456789abc\\ChatGPT.exe",
    "ChatGPT.exe",
    "",
  ]) assert.equal(isTrustedCodexDesktopImage(image, environment), false, image);
  const custom = { ...environment, VIBECODING_CODEX_DESKTOP_DIR: "D:\\Apps\\Codex" };
  assert.equal(isTrustedCodexDesktopImage("D:\\Apps\\Codex\\ChatGPT.exe", custom), true);
  assert.equal(isTrustedCodexDesktopImage("D:\\Apps\\CodexOther\\ChatGPT.exe", custom), false);
  assert.equal(isTrustedCodexDesktopImage("D:\\Apps\\Codex\\helper.exe", custom), false);
});

test("the server verifier refuses when the identity is unknown or untrusted", async () => {
  const environment = { ProgramFiles: "C:\\Program Files" };
  await assert.rejects(createCodexDesktopServerVerifier(async () => { throw new Error("no helper"); },
    environment)("\\\\.\\pipe\\codex-ipc"), /identity is unavailable/u);
  await assert.rejects(createCodexDesktopServerVerifier(async () => "C:\\Temp\\ChatGPT.exe",
    environment)("\\\\.\\pipe\\codex-ipc"), /not served from a Codex installation/u);
  await createCodexDesktopServerVerifier(
    async () => "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1.2.0_x64__0123456789abc\\app\\ChatGPT.exe",
    environment)("\\\\.\\pipe\\codex-ipc");
});

function pipeName(): string {
  return `\\\\.\\pipe\\vibecoding-test-${randomBytes(8).toString("hex")}`;
}

test("the Desktop IPC client does not open the pipe when the server cannot be verified",
  { skip: process.platform !== "win32" }, async (t) => {
    const endpoint = pipeName();
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const asked: string[] = [];
    const refused = new DesktopIpcClient({ endpoint, requestTimeoutMs: 1_000,
      verifyServer: async (name) => { asked.push(name); throw new Error("not Codex"); } });
    await assert.rejects(refused.connect(), /server identity could not be verified/u);
    assert.deepEqual(asked, [endpoint]);
    assert.equal(connections, 0);

    const allowed = new DesktopIpcClient({ endpoint, requestTimeoutMs: 1_000, verifyServer: async () => undefined });
    await assert.rejects(allowed.connect());
    assert.equal(connections, 1, "a verified server is connected to");
  });

test("the Windows helper reports the executable that serves a named pipe",
  { skip: process.platform !== "win32" }, async (t) => {
    const endpoint = pipeName();
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const input = new ActiveWindowInput({ timeoutMs: 60_000 });
    const image = await input.pipeServerImage(endpoint);
    assert.equal(image.toLowerCase(), process.execPath.toLowerCase());
    // This test process is not Codex, so the production rule refuses it.
    assert.equal(isTrustedCodexDesktopImage(image), false);
    await assert.rejects(input.pipeServerImage(pipeName()), /pipe_unavailable/u);
    await assert.rejects(input.pipeServerImage("\\\\.\\pipe\\..\\evil"), /invalid_pipe/u);
  });

test("the Bridge opens the Codex Desktop pipe only when enabled, and always with server verification", async () => {
  const source = await readFile(new URL("../src/runtime/start.ts", import.meta.url), "utf8");
  assert.match(source, /featureEnabled\(CODEX_DESKTOP_IPC_FLAG\)/u);
  assert.match(source, /new DesktopIpcClient\(\{ verifyServer: verifyCodexDesktopServer \}\)/u);
  assert.doesNotMatch(source, /new ReconnectingDesktopIpcClient\(\)/u);
});
