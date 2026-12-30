import type { QuotaArc } from "../../../../shared/watch-ui/model.ts";
import { CodexAppServerClient, type CodexAppServerClientOptions } from "./app-server-client.ts";
import { parseResetInstant, projectQuotaReset, resetInstantFromSeconds } from "../../ui/quota-reset.ts";
import { projectDailyUsageLevels, DAILY_USAGE_DAYS } from "./daily-usage.ts";

interface RateLimitWindow {
  readonly usedPercent: number;
  readonly windowDurationMins: number | null;
  // Codex has emitted both an absolute instant and a relative countdown across
  // versions. Both are accepted; neither is required.
  readonly resetsAt?: number | string | null;
  readonly resetsInSeconds?: number | null;
}

interface RateLimitSnapshot {
  readonly primary: RateLimitWindow | null;
  readonly secondary: RateLimitWindow | null;
}

interface RateLimitsResponse {
  readonly rateLimits: RateLimitSnapshot;
  readonly rateLimitsByLimitId: Readonly<Record<string, RateLimitSnapshot>> | null;
  // Grants that restore a spent window early. Absent on older Codex builds.
  readonly rateLimitResetCredits?: { readonly availableCount?: number } | null;
}

interface AccountTokenUsageResponse {
  readonly dailyUsageBuckets: readonly { readonly startDate: string; readonly tokens: number }[] | null;
}

export interface CodexAccountUsageProjection {
  readonly left: QuotaArc;
  readonly right: QuotaArc;
}

interface RequestClient {
  request<T>(method: string, params?: Readonly<Record<string, unknown>>): Promise<T>;
  notify?(method: string, params?: Readonly<Record<string, unknown>>): void;
  close?(): void;
}

function unavailable(label: string): QuotaArc {
  return { mode: "unavailable", label, valueText: "N/A", sampledAt: null };
}

export function rateLimitWindowLabel(durationMins: number | null): string {
  if (!Number.isFinite(durationMins) || durationMins === null || durationMins <= 0) return "LIMIT";
  if (durationMins === 60) return "HOUR";
  if (durationMins < 24 * 60 && durationMins % 60 === 0) return `${durationMins / 60}H`;
  if (durationMins === 24 * 60) return "DAY";
  if (durationMins === 7 * 24 * 60) return "WEEK";
  if (durationMins >= 28 * 24 * 60 && durationMins <= 31 * 24 * 60) return "MONTH";
  if (durationMins % (24 * 60) === 0) return `${durationMins / (24 * 60)}D`;
  return `${Math.round(durationMins)}M`;
}

export function codexResetInstant(window: RateLimitWindow, now: number): number | null {
  return parseResetInstant(window.resetsAt ?? null) ??
    resetInstantFromSeconds(window.resetsInSeconds ?? null, now);
}

export function projectRateLimitWindow(
  window: RateLimitWindow | null,
  sampledAt: string,
  now: number = Date.parse(sampledAt),
): QuotaArc {
  if (!window || !Number.isFinite(window.usedPercent)) return unavailable("LIMIT");
  const remainingPercent = Math.max(0, Math.min(100, 100 - window.usedPercent));
  const reference = Number.isFinite(now) ? now : Date.now();
  return {
    mode: "remaining",
    label: rateLimitWindowLabel(window.windowDurationMins),
    remainingRatio: remainingPercent / 100,
    valueText: `${Math.round(remainingPercent)}% LEFT`,
    sampledAt,
    ...projectQuotaReset(codexResetInstant(window, reference), reference),
  };
}

function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(tokens >= 10_000_000_000 ? 0 : 1)}B TOKENS`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M TOKENS`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}K TOKENS`;
  return `${Math.max(0, Math.round(tokens))} TOKENS`;
}

function monthlyTokenCounter(usage: AccountTokenUsageResponse | null, sampledAt: string): QuotaArc {
  if (!usage?.dailyUsageBuckets) return unavailable("MONTH");
  const sampled = new Date(sampledAt);
  const total = usage.dailyUsageBuckets.reduce((sum, bucket) => {
    const date = new Date(`${bucket.startDate}T00:00:00Z`);
    return date.getUTCFullYear() === sampled.getUTCFullYear() && date.getUTCMonth() === sampled.getUTCMonth() &&
      Number.isFinite(bucket.tokens) ? sum + bucket.tokens : sum;
  }, 0);
  return { mode: "counter", label: "MONTH", valueText: compactTokens(total), sampledAt };
}

/**
 * The opposite rail: the week's shape, this month's total and the reset credits.
 *
 * Codex reports one rate-limit window, so there is no second quota to draw here.
 * Rather than a counter that only grows, the rail shows seven daily shades - the
 * one thing in this data that actually moves - with the month total and the
 * reset credits as its figures.
 */
function dailyUsageRail(
  usage: AccountTokenUsageResponse | null,
  resetCredits: number,
  sampledAt: string,
): QuotaArc {
  if (!usage?.dailyUsageBuckets) return unavailable("WEEK 7D");
  const buckets = usage.dailyUsageBuckets;
  const sampled = new Date(sampledAt);
  const monthTotal = buckets.reduce((sum, bucket) => {
    const date = new Date(`${bucket.startDate}T00:00:00Z`);
    return date.getUTCFullYear() === sampled.getUTCFullYear() &&
      date.getUTCMonth() === sampled.getUTCMonth() && Number.isFinite(bucket.tokens)
      ? sum + bucket.tokens : sum;
  }, 0);
  return {
    mode: "daily",
    label: "7 DAYS",
    levels: projectDailyUsageLevels(buckets, sampledAt),
    valueText: compactTokens(monthTotal),
    detailText: `${resetCredits} RESETS`,
    sampledAt,
  };
}

export async function readCodexAccountUsage(
  client: RequestClient,
  sampledAt = new Date().toISOString(),
): Promise<CodexAccountUsageProjection> {
  const [limits, tokenUsage] = await Promise.all([
    client.request<RateLimitsResponse>("account/rateLimits/read"),
    client.request<AccountTokenUsageResponse>("account/usage/read").catch(() => null),
  ]);
  const snapshot = limits.rateLimitsByLimitId?.codex ?? limits.rateLimits;
  const left = projectRateLimitWindow(snapshot.primary, sampledAt);
  const resetCredits = Number.isFinite(limits.rateLimitResetCredits?.availableCount)
    ? Number(limits.rateLimitResetCredits?.availableCount) : 0;
  const right = snapshot.secondary
    ? projectRateLimitWindow(snapshot.secondary, sampledAt)
    : dailyUsageRail(tokenUsage, resetCredits, sampledAt);
  return { left, right };
}

export async function discoverCodexAccountUsage(
  options: CodexAppServerClientOptions = {},
): Promise<CodexAccountUsageProjection> {
  const client = new CodexAppServerClient(options);
  try {
    await client.request("initialize", {
      clientInfo: { name: "stopwatch-vibe-bridge", title: "StopWatch Vibe Bridge", version: "0.0.1" },
      capabilities: { experimentalApi: false },
    });
    client.notify("initialized");
    return await readCodexAccountUsage(client);
  } finally {
    client.close();
  }
}
