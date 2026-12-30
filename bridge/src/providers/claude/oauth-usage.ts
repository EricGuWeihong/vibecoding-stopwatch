import { execFile } from "node:child_process";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { readPrivateFile } from "../../runtime/secure-file.ts";
import { parseResetInstant } from "../../ui/quota-reset.ts";
import { resolveClaudeExecutable } from "./cli-capability.ts";

const execFileAsync = promisify(execFile);

export const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const KEYCHAIN_SERVICE = "Claude Code-credentials";

/**
 * A single rate-limit window as reported by the endpoint that Claude Code's own
 * `/usage` panel reads. `utilization` is a 0..1 fraction of the window consumed.
 */
export interface ClaudeUsageWindow {
  readonly utilization: number;
  readonly resetsAt: string | null;
}

export interface ClaudeOAuthUsage {
  readonly fiveHour: ClaudeUsageWindow | null;
  readonly sevenDay: ClaudeUsageWindow | null;
  readonly sevenDayOpus: ClaudeUsageWindow | null;
}

export interface ClaudeOAuthToken {
  readonly accessToken: string;
  /** Always epoch milliseconds, normalized from whichever unit was stored. */
  readonly expiresAt: number | null;
  readonly source: "keychain" | "file";
}

function validAccessToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 20 && value.length <= 4096 &&
    !/[\s\x00-\x1f\x7f]/u.test(value);
}

function parseCredentialsJson(text: string, source: ClaudeOAuthToken["source"]): ClaudeOAuthToken {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("Claude credentials are not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Claude credentials have an unexpected shape");
  }
  const oauth = (parsed as Record<string, unknown>).claudeAiOauth;
  if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) {
    throw new Error("Claude credentials do not contain an OAuth grant");
  }
  const record = oauth as Record<string, unknown>;
  if (!validAccessToken(record.accessToken)) throw new Error("Claude OAuth access token is malformed");
  // Claude Code has stored this as both epoch seconds and epoch milliseconds.
  // Reading it in the wrong unit makes every live grant look long expired, so
  // the magnitude decides rather than an assumption.
  const expiresAt = parseResetInstant(record.expiresAt ?? null);
  return { accessToken: record.accessToken, expiresAt, source };
}

/**
 * Reads the locally stored Claude Code OAuth grant strictly read-only.
 *
 * This never writes, rotates or refreshes the credential. Anthropic has open
 * defects where a second process refreshing the grant invalidates the CLI's own
 * session, so an expired token is treated as unavailable rather than renewed;
 * the caller then falls back to the non-numeric projection.
 *
 * There is deliberately no independent long-lived alternative. A `claude
 * setup-token` grant is scoped for inference and omits `user:profile`, which
 * this endpoint requires, so it can only ever answer
 * `403 OAuth token does not meet scope requirement user:profile`. Offering it
 * as a credential source sent every investigation of an empty usage arc down
 * that path; the only grant that carries the scope is Claude Code's own.
 */
export async function readClaudeOAuthToken(
  environment: NodeJS.ProcessEnv = process.env,
  targetPlatform: NodeJS.Platform = platform(),
): Promise<ClaudeOAuthToken> {
  if (targetPlatform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/bin/security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
        { encoding: "utf8", timeout: 5_000, maxBuffer: MAX_CREDENTIAL_BYTES });
      return parseCredentialsJson(stdout.trim(), "keychain");
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Claude ")) throw error;
      // Fall through: some installs keep the file form even on macOS.
    }
  }
  const bytes = await readPrivateFile(join(homedir(), ".claude", ".credentials.json"), MAX_CREDENTIAL_BYTES);
  return parseCredentialsJson(bytes.toString("utf8"), "file");
}

export const oauthUsageTest = { parseCredentialsJson };

export function tokenIsUsable(token: ClaudeOAuthToken, now: number = Date.now()): boolean {
  // A 60 s guard keeps a token that expires mid-flight from being sent at all.
  return token.expiresAt === null || token.expiresAt - 60_000 > now;
}

// The wire value is a percentage, not a fraction.
//
// A captured live response reports `"utilization": 66` for the five-hour window
// and 48 for the seven-day one. This function used to reject anything above 1,
// so both windows were discarded and parseClaudeOAuthUsage threw "no
// recognizable window" on a perfectly good 200 - the Watch showed SEE /STATUS
// with a valid token and a reachable endpoint. Callers expect the 0..1 fraction
// this type documents, so the scale is normalised here rather than at each use.
function parsePercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return value / 100;
}

function parseResetsAt(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function parseWindow(value: unknown): ClaudeUsageWindow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const utilization = parsePercent(record.utilization);
  if (utilization === null) return null;
  return { utilization, resetsAt: parseResetsAt(record.resets_at) };
}

/**
 * The `limits` array carries the same numbers under a newer shape: a live
 * response pairs `five_hour` 66 with `{kind:"session", percent:66}` and
 * `seven_day` 48 with `{kind:"weekly_all", percent:48}`. It is read only as a
 * fallback for a window the legacy field no longer reports - the endpoint is
 * undocumented and those fields are on their way out, but while both are
 * present the legacy pair stays authoritative rather than being second-guessed.
 */
function parseLimitWindow(value: unknown, kinds: readonly string[]): ClaudeUsageWindow | null {
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.kind !== "string" || !kinds.includes(record.kind)) continue;
    const utilization = parsePercent(record.percent);
    if (utilization === null) continue;
    return { utilization, resetsAt: parseResetsAt(record.resets_at) };
  }
  return null;
}

export function parseClaudeOAuthUsage(value: unknown): ClaudeOAuthUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Claude usage response is not an object");
  }
  const record = value as Record<string, unknown>;
  const usage: ClaudeOAuthUsage = {
    fiveHour: parseWindow(record.five_hour) ?? parseLimitWindow(record.limits, ["session"]),
    sevenDay: parseWindow(record.seven_day) ??
      parseLimitWindow(record.limits, ["weekly_all", "weekly"]),
    sevenDayOpus: parseWindow(record.seven_day_opus) ??
      parseLimitWindow(record.limits, ["weekly_opus"]),
  };
  if (!usage.fiveHour && !usage.sevenDay) {
    // The endpoint is undocumented and may change shape. Reporting nothing is
    // correct; inventing a percentage is not.
    throw new Error("Claude usage response has no recognizable window");
  }
  return usage;
}

/**
 * `User-Agent` is load-bearing: requests without a `claude-code/<version>` agent
 * are aggressively rate limited by the endpoint.
 */
let cachedUserAgent: string | null = null;

export async function claudeUserAgent(executable = resolveClaudeExecutable()): Promise<string> {
  if (cachedUserAgent) return cachedUserAgent;
  try {
    const { stdout } = await execFileAsync(executable, ["--version"],
      { encoding: "utf8", timeout: 5_000, windowsHide: true, maxBuffer: 16 * 1024 });
    const match = /(\d+\.\d+\.\d+)/u.exec(stdout);
    cachedUserAgent = `claude-code/${match ? match[1] : "0.0.0"}`;
  } catch {
    cachedUserAgent = "claude-code/0.0.0";
  }
  return cachedUserAgent;
}

export const claudeUserAgentTest = { reset: (): void => { cachedUserAgent = null; } };

export interface FetchClaudeOAuthUsageOptions {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
  readonly fetchImpl?: typeof fetch;
}

export async function fetchClaudeOAuthUsage(
  token: ClaudeOAuthToken,
  options: FetchClaudeOAuthUsageOptions = {},
): Promise<ClaudeOAuthUsage> {
  const url = options.url ?? CLAUDE_OAUTH_USAGE_URL;
  if (!url.startsWith("https://")) throw new Error("Claude usage endpoint must be https");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
        "User-Agent": options.userAgent ?? await claudeUserAgent(),
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      // The status alone is not the cause: an expired grant and a missing proxy both
      // arrive under codes that read like a permissions problem, and the body is
      // where the endpoint says which it is. Bounded, and only ever the server's
      // own words - the credential is never part of this text.
      let reason = "";
      try {
        const detail = (await response.text()).slice(0, 400);
        const parsed = JSON.parse(detail) as { error?: { message?: unknown } };
        const message = parsed?.error?.message;
        reason = typeof message === "string" ? message : detail;
      } catch { /* not JSON, or unreadable: the status still stands alone */ }
      throw new Error(`Claude usage endpoint returned ${response.status}` +
        (reason ? `: ${reason.replaceAll(/\s+/gu, " ").trim()}` : ""));
    }
    const text = await response.text();
    if (text.length === 0 || text.length > MAX_RESPONSE_BYTES) {
      throw new Error("Claude usage response has an invalid size");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Error("Claude usage response is not valid JSON"); }
    return parseClaudeOAuthUsage(parsed);
  } finally {
    clearTimeout(timer);
  }
}
