import assert from "node:assert/strict";
import test from "node:test";

import { discoverClaudeAccountUsage, projectClaudeOAuthUsage } from "../src/providers/claude/account-usage.ts";
import {
  CLAUDE_OAUTH_BETA_HEADER,
  fetchClaudeOAuthUsage,
  oauthUsageTest,
  parseClaudeOAuthUsage,
  tokenIsUsable,
  type ClaudeOAuthToken,
} from "../src/providers/claude/oauth-usage.ts";

const NOW = Date.parse("2026-08-14T10:00:00Z");
const TOKEN: ClaudeOAuthToken = { accessToken: "sk-ant-oat01-".padEnd(48, "x"), expiresAt: null, source: "environment" };

function parseCredentialsForTest(credentials: unknown): number | null {
  return oauthUsageTest.parseCredentialsJson(JSON.stringify(credentials), "file").expiresAt;
}

const authStatus = (loggedIn: boolean) => async () =>
  ({ loggedIn, authMethod: "oauth", apiProvider: "anthropic" });

// The numbers below are the wire values from a captured live response: the
// endpoint reports a percentage, so 66 means 66% consumed. The previous fixture
// used 0.34 and 0.67, a 0..1 fraction the endpoint has never sent, which is why
// the parser's matching range check went unchallenged while it rejected every
// real window.
test("usage parser reads the endpoint's percentage scale and normalises it", () => {
  const usage = parseClaudeOAuthUsage({
    five_hour: { utilization: 66, resets_at: "2026-08-20T17:29:59.946425+00:00" },
    seven_day: { utilization: 48, resets_at: "2026-08-24T01:59:59.946452+00:00" },
    seven_day_opus: null,
  });
  assert.equal(usage.fiveHour?.utilization, 0.66);
  assert.equal(usage.sevenDay?.utilization, 0.48);
  assert.equal(usage.sevenDay?.resetsAt, "2026-08-24T01:59:59.946452+00:00");
  assert.equal(usage.sevenDayOpus, null);
});

// Same response, legacy windows removed. `limits` carries the identical figures
// under the newer shape, so a window the legacy field stops reporting still
// resolves instead of failing the whole payload.
test("usage parser falls back to the limits array when a legacy window is gone", () => {
  const usage = parseClaudeOAuthUsage({
    five_hour: null,
    seven_day: null,
    limits: [
      { kind: "session", group: "session", percent: 66, severity: "normal",
        resets_at: "2026-08-20T17:29:59.946425+00:00", scope: null, is_active: true },
      { kind: "weekly_all", group: "weekly", percent: 48, severity: "normal",
        resets_at: "2026-08-24T01:59:59.946452+00:00", scope: null, is_active: false },
    ],
  });
  assert.equal(usage.fiveHour?.utilization, 0.66);
  assert.equal(usage.sevenDay?.utilization, 0.48);
});

test("usage parser fails closed on malformed or empty payloads", () => {
  // 101 is out of range on the percentage scale; 1.5 is not - it is 1.5%.
  for (const invalid of [null, [], "x", {}, { five_hour: { utilization: 101 } },
                         { five_hour: { utilization: -1 } },
                         { five_hour: { utilization: "66" } }, { seven_day: {} }]) {
    assert.throws(() => parseClaudeOAuthUsage(invalid));
  }
  // A present window with an unusable reset stays usable; only the reset drops.
  const usage = parseClaudeOAuthUsage({ five_hour: { utilization: 10, resets_at: "later" } });
  assert.equal(usage.fiveHour?.resetsAt, null);
  assert.equal(usage.fiveHour?.utilization, 0.1);
});

test("projection reports remaining capacity and a device-ready reset line", () => {
  const projection = projectClaudeOAuthUsage({
    fiveHour: { utilization: 0.25, resetsAt: new Date(NOW + 90 * 60_000).toISOString() },
    sevenDay: { utilization: 0.6, resetsAt: new Date(NOW + 3 * 24 * 3_600_000).toISOString() },
    sevenDayOpus: null,
  }, new Date(NOW).toISOString(), NOW);
  assert.equal(projection.left.mode, "remaining");
  assert.equal(projection.left.label, "5H");
  assert.equal(projection.left.valueText, "75% LEFT");
  assert.match(String(projection.left.resetText), /^RESETS \d{2}:\d{2}$/u);
  assert.equal(projection.right.valueText, "40% LEFT");
  assert.match(String(projection.right.resetText), /^RESETS [A-Z]{3} \d{1,2}$/u);
});

test("a window the endpoint omits stays non-numeric instead of being back-filled", () => {
  const projection = projectClaudeOAuthUsage(
    { fiveHour: { utilization: 0.1, resetsAt: null }, sevenDay: null, sevenDayOpus: null },
    new Date(NOW).toISOString(), NOW);
  assert.equal(projection.right.mode, "unavailable");
  assert.equal(projection.right.valueText, "SEE /STATUS");
  assert.equal(projection.left.resetText, undefined);
});

test("an expired grant is never refreshed, it degrades", async () => {
  assert.equal(tokenIsUsable({ ...TOKEN, expiresAt: NOW - 1 }, NOW), false);
  assert.equal(tokenIsUsable({ ...TOKEN, expiresAt: NOW + 30_000 }, NOW), false);
  assert.equal(tokenIsUsable({ ...TOKEN, expiresAt: NOW + 600_000 }, NOW), true);

  const degraded: string[] = [];
  const projection = await discoverClaudeAccountUsage({ oauthUsageEnabled: true,
    readAuthStatus: authStatus(true),
    now: () => NOW,
    readToken: async () => ({ ...TOKEN, expiresAt: NOW - 1 }),
    renewToken: async () => undefined,
    fetchUsage: async () => { throw new Error("must not be called"); },
    onDegraded: (reason) => degraded.push(reason),
  });
  assert.deepEqual(degraded, ["claude_oauth_token_expired"]);
  assert.equal(projection.left.valueText, "SEE /STATUS");
});

test("a signed-out account never reaches the usage endpoint", async () => {
  const projection = await discoverClaudeAccountUsage({ oauthUsageEnabled: true,
    readAuthStatus: authStatus(false),
    readToken: async () => { throw new Error("must not be called"); },
  });
  assert.equal(projection.left.valueText, "SIGN IN");
});

test("endpoint failures keep the verified fallback and are reported once", async () => {
  const degraded: string[] = [];
  const projection = await discoverClaudeAccountUsage({ oauthUsageEnabled: true,
    readAuthStatus: authStatus(true),
    now: () => NOW,
    readToken: async () => TOKEN,
    fetchUsage: async () => { throw new Error("Claude usage endpoint returned 429"); },
    onDegraded: (reason) => degraded.push(reason),
  });
  assert.deepEqual(degraded, ["Claude usage endpoint returned 429"]);
  assert.equal(projection.right.valueText, "SEE /STATUS");
});

test("the request carries the beta and claude-code agent headers and refuses plaintext", async () => {
  let seen: Record<string, string> = {};
  const usage = await fetchClaudeOAuthUsage(TOKEN, {
    url: "https://example.invalid/usage",
    userAgent: "claude-code/2.1.152",
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>;
      return new Response(JSON.stringify({ five_hour: { utilization: 50, resets_at: null } }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  assert.equal(usage.fiveHour?.utilization, 0.5);
  assert.equal(seen["anthropic-beta"], CLAUDE_OAUTH_BETA_HEADER);
  assert.equal(seen["User-Agent"], "claude-code/2.1.152");
  assert.equal(seen.Authorization, `Bearer ${TOKEN.accessToken}`);
  await assert.rejects(fetchClaudeOAuthUsage(TOKEN, { url: "http://example.invalid/usage" }),
    /must be https/u);
});

test("a non-2xx or oversized response never becomes a percentage", async () => {
  await assert.rejects(fetchClaudeOAuthUsage(TOKEN, {
    url: "https://example.invalid/usage",
    userAgent: "claude-code/2.1.152",
    fetchImpl: (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch,
  }), /returned 401/u);
  await assert.rejects(fetchClaudeOAuthUsage(TOKEN, {
    url: "https://example.invalid/usage",
    userAgent: "claude-code/2.1.152",
    fetchImpl: (async () => new Response("x".repeat(70_000), { status: 200 })) as unknown as typeof fetch,
  }), /invalid size/u);
});

test("an expiry stored in seconds is not mistaken for a long-expired grant", () => {
  const seconds = Math.floor((NOW + 3_600_000) / 1000);
  const asSeconds = parseCredentialsForTest({ claudeAiOauth: { accessToken: TOKEN.accessToken, expiresAt: seconds } });
  const asMilliseconds = parseCredentialsForTest({ claudeAiOauth: { accessToken: TOKEN.accessToken, expiresAt: NOW + 3_600_000 } });
  assert.equal(asSeconds, asMilliseconds);
  assert.equal(tokenIsUsable({ ...TOKEN, expiresAt: asSeconds }, NOW), true);
});

// A status code says the request was refused, not why. Anthropic answers an
// expired grant with "OAuth access token has expired" and an unproxied request with
// "Request not allowed", both under codes that read like a permissions problem -
// and discarding the body sent one investigation into token scopes and another
// into credentials, when the causes were expiry and a missing proxy.
test("Claude usage failures carry the reason the endpoint gave", async () => {
  const body = JSON.stringify({
    type: "error",
    error: { type: "authentication_error", message: "OAuth access token has expired." },
  });
  await assert.rejects(
    () => fetchClaudeOAuthUsage({ accessToken: "a".repeat(40), expiresAt: null, source: "keychain" }, {
      fetchImpl: async () => new Response(body, { status: 401 }),
      userAgent: "claude-code/1.0.0",
    }),
    (error: Error) => {
      assert.match(error.message, /401/);
      assert.match(error.message, /OAuth access token has expired/);
      return true;
    },
  );
});

test("Claude usage failures never echo the credential", async () => {
  const secret = "sk-ant-secret-value-that-must-not-leak";
  await assert.rejects(
    () => fetchClaudeOAuthUsage({ accessToken: secret, expiresAt: null, source: "keychain" }, {
      fetchImpl: async () => new Response("nope", { status: 403 }),
      userAgent: "claude-code/1.0.0",
    }),
    (error: Error) => {
      assert.ok(!error.message.includes(secret), "failure message must not contain the token");
      return true;
    },
  );
});
