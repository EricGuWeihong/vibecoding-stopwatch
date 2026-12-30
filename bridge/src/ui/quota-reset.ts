import type { QuotaReset } from "../../../shared/watch-ui/model.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN",
                "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

/**
 * Projects a provider-reported reset instant into a short, device-renderable
 * string. The Watch has no timezone database and must never do calendar math on
 * a projected snapshot, so the desktop resolves everything here.
 *
 * Fails closed: an absent, non-finite, or already-elapsed reset produces no
 * fields at all rather than a misleading "resets now".
 */
export function projectQuotaReset(
  resetsAt: unknown,
  now: number = Date.now(),
): QuotaReset {
  const parsed = parseResetInstant(resetsAt);
  if (parsed === null) return {};
  const remaining = parsed - now;
  // A reset in the past is stale upstream data, not a countdown of zero.
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 400 * DAY_MS) return {};
  const at = new Date(parsed);
  const resetsAtIso = at.toISOString();
  if (remaining < HOUR_MS) {
    const minutes = Math.max(1, Math.ceil(remaining / MINUTE_MS));
    return { resetsAt: resetsAtIso, resetText: `RESETS IN ${minutes}M` };
  }
  if (remaining < DAY_MS) {
    return { resetsAt: resetsAtIso, resetText: `RESETS ${pad(at.getHours())}:${pad(at.getMinutes())}` };
  }
  return { resetsAt: resetsAtIso, resetText: `RESETS ${MONTHS[at.getMonth()]} ${at.getDate()}` };
}

/**
 * Accepts the shapes providers actually emit today: an ISO-8601 string
 * (Anthropic OAuth usage), epoch milliseconds, or epoch seconds (Codex App
 * Server). Ambiguity between seconds and milliseconds is resolved by magnitude,
 * and anything outside a plausible window is rejected instead of guessed.
 */
export function parseResetInstant(value: unknown): number | null {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  // 1e12 ms is 2001-09-09; anything smaller cannot be a present-day timestamp in
  // milliseconds, so it is epoch seconds.
  const asMs = value >= 1e12 ? value : value * 1000;
  return asMs >= 1e12 && asMs <= 4e12 ? asMs : null;
}

/**
 * Codex reports some windows as a relative countdown instead of an instant.
 */
export function resetInstantFromSeconds(secondsFromNow: unknown, now: number = Date.now()): number | null {
  if (typeof secondsFromNow !== "number" || !Number.isFinite(secondsFromNow) ||
      secondsFromNow < 0 || secondsFromNow > 400 * 24 * 60 * 60) {
    return null;
  }
  return now + secondsFromNow * 1000;
}
