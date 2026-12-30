import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadDshCompanionConfig, parseDshCompanionConfig } from "../src/providers/dsh/companion-config.ts";
import { defaultDshCompanionRuntimeConfigPath } from "../src/runtime/user-config-paths.ts";

test("DSH Companion config loads a separate private token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-dsh-companion-"));
  try {
    const tokenPath = join(directory, "token");
    const configPath = join(directory, "deepseek-harness-companion.json");
    const token = randomBytes(32).toString("base64url");
    await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
    await chmod(tokenPath, 0o600);
    await writeFile(configPath, JSON.stringify({ version: 1, enabled: true, port: 27971, tokenPath }), { mode: 0o600 });
    await chmod(configPath, 0o600);
    assert.deepEqual(await loadDshCompanionConfig(configPath, "darwin"), {
      port: 27971,
      token,
    });
    // A well-formed placeholder is refused, and the message does not repeat it.
    await writeFile(tokenPath, `${"a".repeat(43)}\n`, { mode: 0o600 });
    await chmod(tokenPath, 0o600);
    await assert.rejects(loadDshCompanionConfig(configPath, "darwin"), (error: unknown) =>
      error instanceof Error && /not random enough/u.test(error.message) && !error.message.includes("aaaa"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("DSH Companion config is strict and uses the VibeCoding config directory", () => {
  assert.throws(() => parseDshCompanionConfig({
    version: 1,
    enabled: true,
    port: 27971,
    tokenPath: "C:\\token",
    extra: true,
  }), /fields/u);
  // Relative to whatever directory the Bridge happens to start in.
  for (const tokenPath of ["token", ".\\token", "../VibeCoding/token"]) {
    assert.throws(() => parseDshCompanionConfig({ version: 1, enabled: true, port: 27971, tokenPath }), /absolute path/u);
  }
  for (const tokenPath of ["C:\\Users\\dev\\AppData\\Local\\VibeCoding\\token", "/home/dev/.config/vibecoding/token"]) {
    assert.equal(parseDshCompanionConfig({ version: 1, enabled: true, port: 27971, tokenPath }).tokenPath, tokenPath);
  }
  assert.equal(defaultDshCompanionRuntimeConfigPath({
    platform: "win32",
    homeDirectory: "C:\\Users\\dev",
    environment: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
  }), "C:\\Users\\dev\\AppData\\Local\\VibeCoding\\deepseek-harness-companion.json");
});

test("DSH Companion config file itself must be private and is absent without error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-dsh-companion-"));
  try {
    assert.equal(await loadDshCompanionConfig(join(directory, "deepseek-harness-companion.json")), null);
    if (process.platform === "win32") return; // ACL-based on Windows; covered by the companion:token round trip.
    const tokenPath = join(directory, "token");
    const configPath = join(directory, "deepseek-harness-companion.json");
    await writeFile(tokenPath, `${randomBytes(32).toString("base64url")}\n`, { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ version: 1, enabled: true, port: 27971, tokenPath }), { mode: 0o600 });
    await chmod(configPath, 0o644);
    // Whoever can rewrite the config can point the Bridge at a token of their own.
    await assert.rejects(loadDshCompanionConfig(configPath), /Sensitive file/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});