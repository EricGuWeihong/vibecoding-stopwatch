import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { QuotaArc } from "../../../../shared/watch-ui/model.ts";
import { projectQuotaReset } from "../../ui/quota-reset.ts";
import { CLAUDE_OAUTH_USAGE_FLAG, featureEnabled } from "../../runtime/feature-flags.ts";
import { resolveClaudeExecutable } from "./cli-capability.ts";
import {
  fetchClaudeOAuthUsage,
  readClaudeOAuthToken,
  tokenIsUsable,
  type ClaudeOAuthUsage,
  type ClaudeUsageWindow,
  type FetchClaudeOAuthUsageOptions,
} from "./oauth-usage.ts";

const execFileAsync = promisify(execFile);

export interface ClaudeAccountUsageProjection {
  readonly left: QuotaArc;
  readonly right: QuotaArc;
}

export interface ClaudeAuthStatus {
  readonly loggedIn: boolean;
  readonly authMethod: string;
  readonly apiProvider: string;
}

export function parseClaudeAuthStatus(value: unknown): ClaudeAuthStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Claude auth status");
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.loggedIn !== "boolean" || typeof candidate.authMethod !== "string" ||
      typeof candidate.apiProvider !== "string" || candidate.authMethod.length > 64 ||
      candidate.apiProvider.length > 64) {
    throw new Error("Invalid Claude auth status fields");
  }
  return {
    loggedIn: candidate.loggedIn,
    authMethod: candidate.authMethod,
    apiProvider: candidate.apiProvider,
  };
}

function unavailable(label: string, valueText: string): QuotaArc {
  return { mode: "unavailable", label, valueText, sampledAt: null };
}

export function projectClaudeAuthStatus(status: ClaudeAuthStatus): ClaudeAccountUsageProjection {
  if (!status.loggedIn) {
    return {
      left: unavailable("ACCOUNT", "SIGN IN"),
      right: unavailable("USAGE", "OFFLINE"),
    };
  }
  return {
    left: unavailable("5H", "SEE /STATUS"),
    right: unavailable("WEEK", "SEE /STATUS"),
  };
}

function projectUsageWindow(
  window: ClaudeUsageWindow | null,
  label: string,
  sampledAt: string,
  now: number,
): QuotaArc | null {
  if (!window) return null;
  const remainingRatio = Math.max(0, Math.min(1, 1 - window.utilization));
  return {
    mode: "remaining",
    label,
    remainingRatio,
    valueText: `${Math.round(remainingRatio * 100)}% LEFT`,
    sampledAt,
    ...projectQuotaReset(window.resetsAt, now),
  };
}

/**
 * Projects the same windows Claude Code's own `/usage` panel shows. Any window
 * the endpoint omits stays non-numeric rather than being back-filled, so the
 * Watch never displays a subscription percentage that no source verified.
 */
export function projectClaudeOAuthUsage(
  usage: ClaudeOAuthUsage,
  sampledAt = new Date().toISOString(),
  now = Date.now(),
): ClaudeAccountUsageProjection {
  return {
    left: projectUsageWindow(usage.fiveHour, "5H", sampledAt, now) ??
      unavailable("5H", "SEE /STATUS"),
    right: projectUsageWindow(usage.sevenDay, "WEEK", sampledAt, now) ??
      unavailable("WEEK", "SEE /STATUS"),
  };
}

export interface DiscoverClaudeAccountUsageOptions {
  readonly executable?: string;
  readonly readAuthStatus?: (executable: string) => Promise<ClaudeAuthStatus>;
  readonly usageOptions?: FetchClaudeOAuthUsageOptions;
  readonly readToken?: typeof readClaudeOAuthToken;
  readonly fetchUsage?: typeof fetchClaudeOAuthUsage;
  readonly now?: () => number;
  readonly onDegraded?: (reason: string) => void;
  /** Test seam for the CLI-driven renewal below. */
  readonly renewToken?: (executable: string) => Promise<void>;
  /** Smallest gap between two renewal attempts, so a broken CLI is not retried hot. */
  readonly renewCooldownMs?: number;
  /**
   * Whether the stored OAuth grant may be read and the usage endpoint queried.
   * Defaults to the `VIBECODING_ENABLE_CLAUDE_OAUTH_USAGE` switch, which is off:
   * that endpoint is not a published interface.
   */
  readonly oauthUsageEnabled?: boolean;
}

async function readClaudeAuthStatus(executable: string): Promise<ClaudeAuthStatus> {
  const { stdout } = await execFileAsync(executable, ["auth", "status", "--json"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  return parseClaudeAuthStatus(JSON.parse(stdout));
}

/**
 * Asks Claude Code to renew its own grant, by giving it work that needs one.
 *
 * The Bridge deliberately never refreshes the credential itself: rotating it
 * behind Claude Code's back can invalidate the user's CLI session, and that
 * failure costs a re-login. Delegating solves the ownership problem outright -
 * the process that owns the grant is the one that renews it - at the cost of a
 * few tokens of inference, once per expiry at most.
 *
 * Measured: `claude auth status` does not renew, and there is no `claude auth
 * refresh`; only a real API call does. So this sends the smallest prompt that
 * still is one. Failure is silent on purpose - the caller degrades exactly as it
 * did before, and a desktop with no CLI on PATH must not turn a missing number
 * into a broken snapshot.
 *
 * It runs in a freshly created, empty temporary directory. Started anywhere
 * else the CLI would load that folder's project settings, hooks and memory
 * files, and a prompt meant only to refresh a credential would run with a
 * project's configuration.
 */
export type ClaudeRenewalRunner = (executable: string, args: readonly string[], cwd: string) => Promise<void>;

const runClaudeRenewal: ClaudeRenewalRunner = async (executable, args, cwd) => {
  await execFileAsync(executable, [...args], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    cwd,
  });
};

export async function renewViaClaudeCode(
  executable: string,
  run: ClaudeRenewalRunner = runClaudeRenewal,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-claude-renew-"));
  try {
    await run(executable, ["-p", "ok"], directory);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

let lastRenewalAt = 0;
export const claudeUsageRenewalTest = { reset: (): void => { lastRenewalAt = 0; } };

export async function discoverClaudeAccountUsage(
  options: string | DiscoverClaudeAccountUsageOptions = {},
): Promise<ClaudeAccountUsageProjection> {
  const resolved: DiscoverClaudeAccountUsageOptions =
    typeof options === "string" ? { executable: options } : options;
  const executable = resolved.executable ?? resolveClaudeExecutable();
  const status = await (resolved.readAuthStatus ?? readClaudeAuthStatus)(executable);
  const fallback = projectClaudeAuthStatus(status);
  if (!status.loggedIn) return fallback;
  // Off by default, and quietly: with the switch off nothing below runs - the
  // stored grant is not read, the endpoint is not called and the CLI is never
  // started to renew anything. The caller shows estimated spend instead.
  if (!(resolved.oauthUsageEnabled ?? featureEnabled(CLAUDE_OAUTH_USAGE_FLAG))) return fallback;
  try {
    const readToken = resolved.readToken ?? readClaudeOAuthToken;
    let token = await readToken();
    let now = (resolved.now ?? Date.now)();
    if (!tokenIsUsable(token, now)) {
      // The Bridge still never rotates the credential itself. It asks the owner
      // to, then re-reads - so a stale grant recovers without the Watch showing
      // SEE /STATUS until the user happens to run Claude Code in a terminal.
      const cooldown = resolved.renewCooldownMs ?? 5 * 60_000;
      if (now - lastRenewalAt < cooldown) {
        resolved.onDegraded?.("claude_oauth_token_expired");
        return fallback;
      }
      lastRenewalAt = now;
      try {
        await (resolved.renewToken ?? renewViaClaudeCode)(executable);
      } catch {
        resolved.onDegraded?.("claude_oauth_renewal_failed");
        return fallback;
      }
      token = await readToken();
      now = (resolved.now ?? Date.now)();
      if (!tokenIsUsable(token, now)) {
        resolved.onDegraded?.("claude_oauth_token_expired");
        return fallback;
      }
    }
    const usage = await (resolved.fetchUsage ?? fetchClaudeOAuthUsage)(token, resolved.usageOptions ?? {});
    return projectClaudeOAuthUsage(usage, new Date(now).toISOString(), now);
  } catch (error) {
    resolved.onDegraded?.(error instanceof Error ? error.message : "claude_usage_unavailable");
    return fallback;
  }
}
