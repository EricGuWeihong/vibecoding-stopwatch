import assert from "node:assert/strict";
import test from "node:test";

import { resolveOwningApplication } from "../src/desktop/owning-application.ts";

/** The real shape, taken from `ps -o pid,ppid,comm` on this machine. */
const CLAUDE_DESKTOP_TREE = new Map([
  [67145, { pid: 67145, ppid: 67144, command: "/Users/e/Library/Application Support/Claude/claude-code/2.1.234/claude.app/Contents/MacOS/claude" }],
  [67144, { pid: 67144, ppid: 51874, command: "/Applications/Claude.app/Contents/Helpers/disclaimer" }],
  [51874, { pid: 51874, ppid: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude" }],
]);

const TERMINAL_TREE = new Map([
  [79458, { pid: 79458, ppid: 78735, command: "claude" }],
  [78735, { pid: 78735, ppid: 78734, command: "-/bin/zsh" }],
  [78734, { pid: 78734, ppid: 51601, command: "/usr/bin/login" }],
  [51601, { pid: 51601, ppid: 1, command: "/Applications/Ghostty.app/Contents/MacOS/ghostty" }],
]);

function reader(tree: Map<number, { pid: number; ppid: number; command: string }>) {
  return async (pid: number) => tree.get(pid) ?? null;
}

const bundleIds: Record<string, string> = {
  "/Applications/Claude.app": "com.anthropic.claudefordesktop",
  "/Applications/Ghostty.app": "com.mitchellh.ghostty",
};
const readBundleId = async (appPath: string) => bundleIds[appPath] ?? null;

// A Claude Code session hosted inside Claude Desktop has no tty; its owner is
// the desktop application several processes up the tree.
test("a desktop-hosted session resolves to the hosting application", async () => {
  const owner = await resolveOwningApplication(67145,
    { readProcess: reader(CLAUDE_DESKTOP_TREE), readBundleId });

  assert.deepEqual(owner, { bundleId: "com.anthropic.claudefordesktop", appPath: "/Applications/Claude.app" });
});

// The nested claude.app under Application Support is the CLI's own wrapper, not
// something the window server can bring forward - the walk must not stop there.
test("the nested CLI bundle is skipped in favour of the real application", async () => {
  const owner = await resolveOwningApplication(67145,
    { readProcess: reader(CLAUDE_DESKTOP_TREE), readBundleId });

  assert.notEqual(owner?.appPath, undefined);
  assert.ok(!owner!.appPath.includes("Application Support"), `stopped at ${owner!.appPath}`);
});

test("a terminal session resolves to the terminal application", async () => {
  const owner = await resolveOwningApplication(79458,
    { readProcess: reader(TERMINAL_TREE), readBundleId });

  assert.deepEqual(owner, { bundleId: "com.mitchellh.ghostty", appPath: "/Applications/Ghostty.app" });
});

test("a tree with no application at all resolves to nothing", async () => {
  const owner = await resolveOwningApplication(500, {
    readProcess: reader(new Map([
      [500, { pid: 500, ppid: 1, command: "/usr/bin/some-daemon" }],
    ])),
    readBundleId,
  });

  assert.equal(owner, null);
});

test("a broken or circular tree terminates instead of walking forever", async () => {
  const owner = await resolveOwningApplication(10, {
    readProcess: reader(new Map([
      [10, { pid: 10, ppid: 11, command: "a" }],
      [11, { pid: 11, ppid: 10, command: "b" }],
    ])),
    readBundleId,
  });

  assert.equal(owner, null);
});
