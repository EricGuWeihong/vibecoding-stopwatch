import assert from "node:assert/strict";
import test from "node:test";

import { ActiveWindowInputError } from "../src/input/active-window-input.ts";
import { ClaudeAppFocusAdapter } from "../src/desktop/claude-app-focus.ts";
import type { SessionState } from "../src/domain/session.ts";

const session: SessionState = {
  hostId: "macbook-air",
  provider: "claude",
  sessionId: "5e551013-0000-4000-8000-000000000003",
  ownership: "observed",
  connectivity: "online",
  execution: "running",
  outcome: "none",
  attention: "none",
  delivery: "accepted",
  updatedAt: "2026-08-21T09:00:00.000Z",
  localPid: 79458,
};

/**
 * Neither Claude Desktop nor a terminal exposes its conversations or tabs to the
 * window server, so the conversation itself cannot be addressed. Bringing its
 * application forward is the most that can honestly be done, and it is reported
 * as exactly that rather than as a focus.
 */
test("focusing a Claude session activates its owning application", async () => {
  const activated: string[] = [];
  const adapter = new ClaudeAppFocusAdapter({
    resolveOwner: async () => ({ bundleId: "com.mitchellh.ghostty", appPath: "/Applications/Ghostty.app" }),
    activate: async (bundleId) => { activated.push(bundleId); },
  });

  const result = await adapter.focus(session);

  assert.deepEqual(result, { status: "app_focused", app: "com.mitchellh.ghostty" });
  assert.deepEqual(activated, ["com.mitchellh.ghostty"]);
});

test("a background agent with no local process raises Claude Desktop", async () => {
  // `claude agents --json` publishes a pid for interactive sessions only, and a
  // background agent carries no field linking it to its parent. Reporting it as
  // unsupported left every background task on the Watch inert, so the hosting
  // application is raised instead - the same outcome an interactive session
  // gets, still short of switching the conversation.
  const activated: string[] = [];
  const adapter = new ClaudeAppFocusAdapter({
    resolveOwner: async () => { throw new Error("must not be called without a pid"); },
    activate: async (bundleId) => { activated.push(bundleId); },
  });

  const { localPid: _dropped, ...withoutPid } = session;
  const result = await adapter.focus(withoutPid);

  assert.deepEqual(result, { status: "app_focused", app: "com.anthropic.claudefordesktop" });
  assert.deepEqual(activated, ["com.anthropic.claudefordesktop"]);
});

test("a background agent stays unsupported when Claude Desktop is not running", async () => {
  const adapter = new ClaudeAppFocusAdapter({
    resolveOwner: async () => { throw new Error("must not be called without a pid"); },
    activate: async () => {
      throw new ActiveWindowInputError("application_not_running", "Claude is not running.");
    },
  });

  const { localPid: _dropped, ...withoutPid } = session;
  const result = await adapter.focus(withoutPid);

  // Nothing failed: there is simply no window to raise, and the helper does not
  // launch the application behind the wearer.
  assert.equal(result.status, "unsupported");
});

test("a process whose application cannot be resolved is unsupported", async () => {
  const adapter = new ClaudeAppFocusAdapter({
    resolveOwner: async () => null,
    activate: async () => { throw new Error("must not be called"); },
  });

  assert.equal((await adapter.focus(session)).status, "unsupported");
});

test("an application that refuses to come forward is reported as failed", async () => {
  const adapter = new ClaudeAppFocusAdapter({
    resolveOwner: async () => ({ bundleId: "com.mitchellh.ghostty", appPath: "/Applications/Ghostty.app" }),
    activate: async () => { throw new Error("application_not_running"); },
  });

  const result = await adapter.focus(session);

  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.reason : "", /application_not_running/u);
});
