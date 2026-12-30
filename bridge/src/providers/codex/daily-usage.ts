/**
 * Projects the last seven whole days of Codex token usage into shade levels.
 *
 * The device draws the right rail as seven segments, oldest at the top and
 * yesterday at the bottom, so the week reads as a column of intensity. A day
 * with no usage keeps the plain rail colour; any usage is drawn in the provider
 * colour, darker the heavier the day.
 *
 * The ramp is computed here rather than on the device for the same reason the
 * reset text is: the device has no timezone database and must not derive
 * calendar days from a projected snapshot, and a log scale is not something to
 * spend device cycles on either.
 */

export interface DailyUsageBucket {
  readonly startDate: string;
  readonly tokens: number;
}

/** Whole days ending yesterday. Today is excluded: its bucket appears late. */
export const DAILY_USAGE_DAYS = 7;

/**
 * Level 0 is "no usage"; 1..MAX are the drawn shades, palest to the full
 * provider colour. The Watch draws five shades in all, 0 included.
 */
export const DAILY_USAGE_MAX_LEVEL = 4;

function dayKey(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

export function projectDailyUsageLevels(
  buckets: readonly DailyUsageBucket[],
  sampledAt: string,
): readonly number[] {
  const sampled = Date.parse(sampledAt);
  if (!Number.isFinite(sampled)) return Array.from({ length: DAILY_USAGE_DAYS }, () => 0);

  const byDay = new Map<string, number>();
  for (const bucket of buckets) {
    if (typeof bucket?.startDate !== "string" || !Number.isFinite(bucket.tokens)) continue;
    if (bucket.tokens > 0) byDay.set(bucket.startDate, bucket.tokens);
  }

  const day = 24 * 60 * 60 * 1000;
  const tokens: number[] = [];
  for (let back = DAILY_USAGE_DAYS; back >= 1; back -= 1) {
    tokens.push(byDay.get(dayKey(sampled - back * day)) ?? 0);
  }

  // One shade per order of magnitude below the busiest day in view.
  //
  // Normalising log10(value) against log10(busiest) instead looks reasonable and
  // is not: real daily figures start high, so log10(117K)=5.07 is already 61% of
  // log10(180M)=8.26 and days three orders of magnitude apart land on the same
  // shade. Measuring the distance *down from the peak* keeps each step meaning
  // one decade, which is also what makes the column readable at a glance.
  const busiest = Math.max(...tokens);
  if (busiest <= 0) return tokens.map(() => 0);

  return tokens.map((value) => {
    if (value <= 0) return 0;
    const decadesBelowPeak = Math.floor(Math.log10(busiest / value));
    // Anything non-zero keeps at least the lightest shade: a quiet day is still
    // a day the wearer worked, and dropping it to the empty rail would read as
    // "nothing happened".
    return Math.max(1, DAILY_USAGE_MAX_LEVEL - decadesBelowPeak);
  });
}
