import assert from "node:assert/strict";
import test from "node:test";
import {
  capabilitiesFromClaudeProbe,
  probeClaudeCliText,
} from "../src/providers/claude/cli-capability.ts";

test("Claude 2.1.152 exposes hook approvals but not absent CLI flags", () => {
  const probe = probeClaudeCliText(
    "claude",
    "2.1.152 (Claude Code)\n",
    "--permission-mode <mode>\n--include-hook-events\n",
  );
  assert.equal(probe.permissionRequestHook, true);
  assert.equal(probe.sessionPermissionUpdates, true);
  assert.equal(probe.permissionPromptToolFlag, false);
  assert.equal(probe.channelPermissionRelayFlag, false);
  assert.equal(capabilitiesFromClaudeProbe(probe).approveForSession, "bridge_policy");
});

test("unknown Claude versions fail closed for approvals", () => {
  const probe = probeClaudeCliText("claude", "unknown", "");
  const capabilities = capabilitiesFromClaudeProbe(probe);
  assert.equal(capabilities.canApproveOnce, false);
  assert.equal(capabilities.canRejectApproval, false);
  assert.equal(capabilities.approveForSession, "unsupported");
});
