import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadClaudePermissionHookConfig, parseClaudePermissionHookConfig } from "../src/providers/claude/permission-hook-config.ts";
import {
  buildClaudePermissionHookSettings,
  claudePermissionHookConfigCliTest,
} from "../src/providers/claude/permission-hook-config-cli.ts";

test("Claude Hook config loads a separate private token without admin paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-claude-hook-"));
  const tokenPath = join(directory, "token");
  const configPath = join(directory, "claude-hook.json");
  await writeFile(tokenPath, `${"a".repeat(43)}\n`, { mode: 0o600 });
  await chmod(tokenPath, 0o600);
  await writeFile(configPath, JSON.stringify({ version: 1, enabled: true, port: 9444, tokenPath }));
  assert.deepEqual(await loadClaudePermissionHookConfig(configPath, "darwin"), {
    port: 9444, token: "a".repeat(43),
  });
});

test("Claude Hook config and setup arguments are strict", () => {
  assert.throws(() => parseClaudePermissionHookConfig({
    version: 1, enabled: true, port: 9444, tokenPath: "/tmp/token", extra: true,
  }), /fields/u);
  assert.equal(claudePermissionHookConfigCliTest.parseArguments(["--port", "9555"]).port, 9555);
  assert.throws(() => claudePermissionHookConfigCliTest.parseArguments(["--port", "80"]), /port/u);
  assert.throws(() => claudePermissionHookConfigCliTest.parseArguments(["--token", "secret"]), /argument/u);
});

test("Claude Hook settings use official shell-free exec form on macOS and Windows", () => {
  assert.deepEqual(buildClaudePermissionHookSettings("C:\\Program Files\\nodejs\\node.exe", "C:\\Vibe Coding\\permission-hook-client.ts"), {
    hooks: {
      PermissionRequest: [{
        matcher: "*",
        hooks: [{
          type: "command",
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: ["C:\\Vibe Coding\\permission-hook-client.ts"],
          timeout: 600,
        }],
      }],
    },
  });
});
