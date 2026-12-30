import assert from "node:assert/strict";
import test from "node:test";

import {
  parseClaudeAuthStatus,
  projectClaudeAuthStatus,
} from "../src/providers/claude/account-usage.ts";

test("Claude auth status distinguishes signed-out from unknown quota", () => {
  const status = parseClaudeAuthStatus({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" });
  const quota = projectClaudeAuthStatus(status);
  assert.equal(quota.left.valueText, "SIGN IN");
  assert.equal(quota.right.valueText, "OFFLINE");
});

test("Claude signed-in status does not invent a subscription percentage", () => {
  const quota = projectClaudeAuthStatus({ loggedIn: true, authMethod: "oauth", apiProvider: "firstParty" });
  assert.equal(quota.left.mode, "unavailable");
  assert.equal(quota.left.valueText, "SEE /STATUS");
  assert.equal(quota.right.valueText, "SEE /STATUS");
});

test("Claude auth status parser fails closed on malformed output", () => {
  assert.throws(() => parseClaudeAuthStatus({ loggedIn: "yes" }), /Invalid/);
});
