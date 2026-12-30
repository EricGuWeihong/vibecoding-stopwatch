import type { ProviderId, SessionState } from "../domain/session.ts";
import type { WatchTaskRow } from "../../../shared/watch-ui/model.ts";

export interface ProviderSessionDiscovery {
  readonly provider: ProviderId;
  readonly available: boolean;
  readonly sessions: readonly SessionState[];
  readonly tasks: readonly WatchTaskRow[];
  readonly skippedCount: number;
  readonly nextCursor?: string | null;
  readonly reason?: "command_unavailable" | "invalid_output" | "provider_error";
}

export function safeTaskTitle(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.replaceAll(/\s+/g, " ").trim();
  if (!normalized) return fallback;
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized;
}

export function unixSecondsToIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const date = new Date(value * 1_000);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

export function timestampToIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    const milliseconds = value >= 10_000_000_000 ? value : value * 1_000;
    const date = new Date(milliseconds);
    return Number.isNaN(date.valueOf()) ? null : date.toISOString();
  }
  if (typeof value !== "string") return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}
