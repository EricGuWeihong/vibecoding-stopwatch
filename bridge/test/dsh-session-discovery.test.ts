import assert from "node:assert/strict";
import test from "node:test";
import { projectDshDesktopSessions } from "../src/providers/dsh/session-discovery.ts";

test("Official Desktop projection preserves exact session ID, including an unfired fork", () => {
  const result = projectDshDesktopSessions({ protocolVersion: "2", applicationId: "deepseek-harness-desktop",
    sampledAt: new Date().toISOString(), ready: true, sessions: [{
      sessionId: "5e551011-0000-4000-8000-000000000001", title: "DSH 示例对话",
      cwd: "C:\\work", updatedAt: new Date().toISOString(), execution: "idle",
    }] });
  assert.equal(result[0]?.title, "DSH 示例对话");
  assert.equal(result[0]?.sessionId, "5e551011-0000-4000-8000-000000000001");
});
