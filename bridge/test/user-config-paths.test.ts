import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { bridgeStartTest } from "../src/runtime/start.ts";
import {
  defaultBridgeConfigDirectory,
  defaultBridgeHealthPath,
  defaultBridgeRuntimeConfigPath,
  defaultClaudeHookRuntimeConfigPath,
  defaultNotificationHistoryPath,
  defaultVoiceRuntimeConfigPath,
  defaultVoiceSpoolDirectory,
} from "../src/runtime/user-config-paths.ts";

test("user Bridge paths are current-user and admin-free on macOS", () => {
  assert.equal(defaultBridgeConfigDirectory({
    platform: "darwin",
    homeDirectory: "/Users/tester",
  }), "/Users/tester/Library/Application Support/VibeCoding");
});

test("user Bridge paths are current-user and admin-free on Windows", () => {
  assert.equal(defaultBridgeRuntimeConfigPath({
    platform: "win32",
    homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\runtime.json");
  assert.equal(defaultVoiceRuntimeConfigPath({
    platform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\voice.json");
  assert.equal(defaultVoiceSpoolDirectory({
    platform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\voice-spool");
  assert.equal(defaultClaudeHookRuntimeConfigPath({
    platform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\claude-hook.json");
  assert.equal(defaultNotificationHistoryPath({
    platform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\notifications.json");
  assert.equal(defaultBridgeHealthPath({
    platform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\bridge-health.json");
});

test("Bridge start accepts only one explicit runtime file", () => {
  assert.equal(bridgeStartTest.runtimeConfigPath([]), null);
  assert.equal(bridgeStartTest.runtimeConfigPath(["--config", "./runtime.json"]),
    resolveForTest("runtime.json"));
  assert.throws(() => bridgeStartTest.runtimeConfigPath(["--config"]), /Usage/);
  assert.throws(() => bridgeStartTest.runtimeConfigPath(["--unknown", "value"]), /Usage/);
});

function resolveForTest(name: string): string {
  return resolve(name);
}
