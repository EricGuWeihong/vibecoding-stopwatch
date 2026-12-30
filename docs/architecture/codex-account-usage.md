# Codex account usage projection

Updated: 2026-08-11

## Data source

VibeCoding reads Codex subscription/account state from the official App Server bundled with the locally installed Codex App. The current binary (`codex-cli 0.147.0-alpha.6.5`) generates v2 protocol bindings that include:

- `account/rateLimits/read`
- `account/usage/read`
- `account/rateLimits/updated`

The generated `RateLimitWindow` carries `usedPercent`, `windowDurationMins`, and `resetsAt`. VibeCoding converts `100 - usedPercent` to the remaining colored arc and derives the visible label from the actual duration. It does not assume that primary and secondary always mean week and month.

The public [OpenAI Organization Usage API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage) reports API organization usage and requires an Admin API key. It is not used as a substitute for Codex App subscription limits.

## Current projection rules

1. Prefer `rateLimitsByLimitId.codex` when the multi-bucket response contains it; otherwise use the backward-compatible `rateLimits` snapshot.
2. Project the primary and secondary subscription windows independently.
3. If no secondary subscription window exists, aggregate `account/usage/read.dailyUsageBuckets` for the current calendar month and show a token counter rather than inventing a monthly percentage.
4. Preserve the last verified quota snapshot across transient App Server startup failures. A failed refresh must not replace a valid reading with `N/A`.
5. Never send account identifiers, credentials, task text, or Codex state files to the Watch.

## Verified local sample

The read-only smoke returned a real weekly subscription window and no secondary percentage window. During implementation the live value changed from 44% to 42% remaining, while the current-month aggregate stayed at 88M tokens. That change was visible in the simulator and confirms the display is not populated by static demo values.

Run the read-only check with:

```text
node bridge/src/codex-account-usage-smoke.ts
```

This command must run with the same local user context as the Codex App so the App Server can access its own state.
