import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readClaudeDesktopSessionTitles } from "../src/providers/claude/desktop-session-titles.ts";
import { parseClaudeAgentsJson } from "../src/providers/claude/session-discovery.ts";

function sessionStore(records: readonly Record<string, unknown>[]): string {
  const root = mkdtempSync(join(tmpdir(), "claude-sessions-"));
  const dir = join(root, "org-1", "user-1");
  mkdirSync(dir, { recursive: true });
  for (const [index, record] of records.entries()) {
    writeFileSync(join(dir, `local_${index}.json`), JSON.stringify(record), "utf8");
  }
  return root;
}

test("desktop session titles map a CLI session id to the title the desktop app shows", () => {
  const root = sessionStore([
    { sessionId: "local_0000aa01", cliSessionId: "5e551014-0000-4000-8000-000000000004", title: "示例：固件构建" },
    { sessionId: "local_0000aa02", cliSessionId: "5e551015-0000-4000-8000-000000000005", title: "示例：模拟器调试" },
  ]);

  const titles = readClaudeDesktopSessionTitles(root);

  assert.equal(titles.get("5e551014-0000-4000-8000-000000000004"), "示例：固件构建");
  assert.equal(titles.get("5e551015-0000-4000-8000-000000000005"), "示例：模拟器调试");
});

test("desktop session titles skip unreadable records rather than failing the discovery pass", () => {
  const root = sessionStore([
    { sessionId: "local_a", cliSessionId: "keep-me", title: "Kept" },
    { sessionId: "local_b", title: "No CLI session id" },
    { sessionId: "local_c", cliSessionId: "no-title" },
    { sessionId: "local_d", cliSessionId: "blank-title", title: "   " },
  ]);
  writeFileSync(join(root, "org-1", "user-1", "local_broken.json"), "{ not json", "utf8");

  const titles = readClaudeDesktopSessionTitles(root);

  assert.deepEqual([...titles.entries()], [["keep-me", "Kept"]]);
});

test("desktop session titles are empty when the store does not exist", () => {
  assert.equal(readClaudeDesktopSessionTitles(join(tmpdir(), "claude-sessions-absent-xyz")).size, 0);
});

test("Claude tasks prefer the desktop title over the agent nickname", () => {
  const stdout = JSON.stringify([
    { pid: 78364, cwd: "/w", kind: "interactive", startedAt: 1787234568793, sessionId: "5e551014", name: "m5-stopwatch-fd" },
    { pid: 79458, cwd: "/w", kind: "interactive", startedAt: 1787234997045, sessionId: "5e551013", name: "m5-stopwatch-47" },
  ]);

  const discovery = parseClaudeAgentsJson(stdout, "macbook-air", new Map([["5e551014", "示例：固件构建"]]));

  assert.equal(discovery.tasks[0]?.title, "示例：固件构建");
  // No desktop record: the CLI nickname is still better than a generic fallback.
  assert.equal(discovery.tasks[1]?.title, "m5-stopwatch-47");
});

// The focus adapter traces a session to the application hosting it through the
// process tree, so it needs the pid `claude agents --json` already reports. The
// field was declared on SessionState and consumed by the adapter but never
// populated, so every Claude tap answered "no local process" and nothing was
// ever brought forward - and the adapter's own tests passed because they inject
// a session that has it.
test("Claude sessions carry the local pid the focus adapter traces", () => {
  const stdout = JSON.stringify([
    { pid: 78364, cwd: "/w", kind: "interactive", startedAt: 1787234568793, sessionId: "5e551014", name: "n" },
    { id: "7820313f", cwd: "/w", kind: "background", startedAt: 1787158925564, sessionId: "7820313f", state: "done" },
  ]);

  const discovery = parseClaudeAgentsJson(stdout, "macbook-air");

  assert.equal(discovery.sessions[0]?.localPid, 78364);
  // A record without a pid must not invent one.
  assert.equal(discovery.sessions[1]?.localPid, undefined);
});
