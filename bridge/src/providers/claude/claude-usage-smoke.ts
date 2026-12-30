import { discoverClaudeAccountUsage } from "./account-usage.ts";
import { readClaudeOAuthToken, tokenIsUsable } from "./oauth-usage.ts";

/**
 * Read-only Claude subscription usage probe.
 *
 * It prints only where the grant came from, whether it is still valid, and the
 * projected arcs. It never prints the token, the account identity or any
 * session content, and it never refreshes or rewrites the stored credential.
 */
async function main(): Promise<void> {
  const degraded: string[] = [];
  let tokenSource = "unavailable";
  let tokenValid = false;
  let tokenExpiresAt: string | null = null;
  try {
    const token = await readClaudeOAuthToken();
    tokenSource = token.source;
    tokenValid = tokenIsUsable(token);
    tokenExpiresAt = token.expiresAt === null ? null : new Date(token.expiresAt).toISOString();
  } catch (error) {
    degraded.push(`token: ${error instanceof Error ? error.message : "unknown"}`);
  }
  const projection = await discoverClaudeAccountUsage({
    onDegraded: (reason) => degraded.push(reason),
  });
  process.stdout.write(`${JSON.stringify({
    tokenSource,
    tokenValid,
    tokenExpiresAt,
    now: new Date().toISOString(),
    left: projection.left,
    right: projection.right,
    degraded,
  }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`Claude usage probe failed: ${error instanceof Error ? error.message : "unknown"}\n`);
  process.exitCode = 1;
});
