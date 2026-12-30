import assert from "node:assert/strict";
import test from "node:test";

import { resolveCodexExecutable } from "../src/providers/codex/app-server-client.ts";

test("Codex executable resolution honors an explicit Bridge override", () => {
  assert.equal(resolveCodexExecutable({
    env: { VIBECODING_CODEX_EXECUTABLE: "/managed/codex" },
    platform: "darwin",
    exists: () => false,
  }), "/managed/codex");
});

test("Codex executable resolution uses PATH when no official bundle exists", () => {
  assert.equal(resolveCodexExecutable({
    env: { PATH: "/opt/vibe/bin:/usr/bin" },
    platform: "darwin",
    exists: (path) => path === "/opt/vibe/bin/codex",
  }), "/opt/vibe/bin/codex");
});

test("Codex executable resolution prefers the official macOS bundle over PATH", () => {
  const bundled = "/Applications/ChatGPT.app/Contents/Resources/codex";
  assert.equal(resolveCodexExecutable({
    env: { PATH: "/Users/tester/bin:/usr/bin" }, platform: "darwin", homeDirectory: "/Users/tester",
    exists: (path) => path === bundled || path === "/Users/tester/bin/codex",
  }), bundled);
});

test("Codex executable resolution finds the installed macOS ChatGPT bundle", () => {
  const bundled = "/Applications/ChatGPT.app/Contents/Resources/codex";
  assert.equal(resolveCodexExecutable({
    env: { PATH: "/usr/bin" },
    platform: "darwin",
    homeDirectory: "/Users/tester",
    exists: (path) => path === bundled,
  }), bundled);
});

test("Codex executable resolution keeps the portable command fallback", () => {
  assert.equal(resolveCodexExecutable({
    env: { PATH: "" },
    platform: "win32",
    exists: () => false,
  }), "codex");
});

test("Codex executable resolution prefers a native Windows executable over an earlier batch shim", () => {
  const shim = "C:\\Users\\tester\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex\\codex.bat";
  const executable = "C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin\\release\\codex.exe";
  assert.equal(resolveCodexExecutable({
    env: {
      PATH: "C:\\Users\\tester\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex;C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin\\release",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    },
    platform: "win32",
    exists: (path) => path === shim || path === executable,
  }), executable);
});
