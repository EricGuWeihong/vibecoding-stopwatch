/**
 * Estimated spend per local calendar day, and its projection onto the Watch's
 * two quota rails for providers that have no subscription quota to show.
 *
 * Left rail: the last 30 days including today, as a gauge (fill = spend / red
 * line). Right rail: the last 7 days including today, one shade per day, oldest
 * at the top. Both carry a tone (1 normal, 2 high, 3 very high) that newer
 * firmware uses as the fill colour; older firmware ignores it and still shows
 * the gauge, the day shades and the figures.
 */

import type { QuotaArc } from "../../../shared/watch-ui/index.ts";

/** USD per local day, keyed "YYYY-MM-DD". */
export type DailySpend = ReadonlyMap<string, number>;

export interface SpendThresholds {
  readonly weekHighUsd: number;
  readonly weekVeryHighUsd: number;
  readonly monthHighUsd: number;
  readonly monthVeryHighUsd: number;
}

/** Default spend lines; adjust to your own usage. */
export const DEFAULT_SPEND_THRESHOLDS: SpendThresholds = {
  weekHighUsd: 1_500,
  weekVeryHighUsd: 2_500,
  monthHighUsd: 6_000,
  monthVeryHighUsd: 10_000,
};

export type SpendTone = 1 | 2 | 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Local calendar date, matching the DSH cost-meter ledger's day keys. */
export function localDayKey(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The last `count` local days ending today, oldest first. */
export function recentDayKeys(now: number, count: number): string[] {
  const keys: string[] = [];
  // Step from local noon so a daylight-saving shift can never skip or repeat a day.
  const today = new Date(now);
  const noon = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12).getTime();
  for (let back = count - 1; back >= 0; back -= 1) keys.push(localDayKey(noon - back * DAY_MS));
  return keys;
}

export function sumDays(spend: DailySpend, keys: readonly string[]): number {
  return keys.reduce((total, key) => total + (spend.get(key) ?? 0), 0);
}

export function toneFor(value: number, high: number, veryHigh: number): SpendTone {
  if (value >= veryHigh) return 3;
  if (value >= high) return 2;
  return 1;
}

/**
 * Compact USD that fits the 72 px rail label: $5.80, $286, $1.4K, $12K.
 * Two significant figures above $1,000 - the estimate is not more precise.
 */
export function formatUsd(value: number): string {
  const usd = Math.max(0, value);
  if (usd === 0) return "$0";
  if (usd < 10) return `$${usd.toFixed(2)}`;
  if (usd < 1_000) return `$${Math.round(usd)}`;
  if (usd < 9_950) return `$${(usd / 1_000).toFixed(1)}K`;
  if (usd < 999_500) return `$${Math.round(usd / 1_000)}K`;
  return `$${(usd / 1_000_000).toFixed(1)}M`;
}

/**
 * One shade per day (0..4) on an absolute ladder derived from the weekly lines,
 * so the same shade always means roughly the same amount of money. The Watch
 * draws 0 as the grey-white rail and 4 in the full provider colour; 3 is a day
 * at the weekly "high" pace, 4 at the "very high" pace.
 */
export function dayLevel(usd: number, thresholds: SpendThresholds): number {
  if (usd <= 0) return 0;
  const high = thresholds.weekHighUsd / 7;
  const veryHigh = thresholds.weekVeryHighUsd / 7;
  if (usd >= veryHigh) return 4;
  if (usd >= high) return 3;
  if (usd >= high * 0.4) return 2;
  return 1;
}

export interface SpendRails {
  readonly left: QuotaArc;
  readonly right: QuotaArc;
}

export interface ProjectSpendOptions {
  readonly now: number;
  /** When the figures last changed; keeps the snapshot revision stable between reads. */
  readonly sampledAt: string;
  readonly thresholds?: SpendThresholds;
  /** Set when the source could not be read recently, e.g. "STALE 2H". */
  readonly staleText?: string;
}

export function projectSpendRails(spend: DailySpend, options: ProjectSpendOptions): SpendRails {
  const thresholds = options.thresholds ?? DEFAULT_SPEND_THRESHOLDS;
  const month = sumDays(spend, recentDayKeys(options.now, 30));
  const weekKeys = recentDayKeys(options.now, 7);
  const week = sumDays(spend, weekKeys);
  const today = spend.get(weekKeys[weekKeys.length - 1]!) ?? 0;
  const ratio = Math.max(0, Math.min(1, month / thresholds.monthVeryHighUsd));
  const left: QuotaArc = {
    mode: "remaining",
    label: "30 DAYS",
    // Fill grows bottom-up with spend; the firmware draws whatever ratio it is given.
    remainingRatio: Math.round(ratio * 100) / 100,
    valueText: `${formatUsd(month)} EST`,
    sampledAt: options.sampledAt,
    tone: toneFor(month, thresholds.monthHighUsd, thresholds.monthVeryHighUsd),
    ...(options.staleText ? { resetText: options.staleText } : {}),
  };
  const right: QuotaArc = {
    mode: "daily",
    label: "7 DAYS",
    levels: weekKeys.map((key) => dayLevel(spend.get(key) ?? 0, thresholds)),
    valueText: `${formatUsd(week)} EST`,
    detailText: `TODAY ${formatUsd(today)}`,
    sampledAt: options.sampledAt,
    tone: toneFor(week, thresholds.weekHighUsd, thresholds.weekVeryHighUsd),
  };
  return { left, right };
}
