/**
 * Integrations that rely on interfaces their vendors have not published.
 *
 * Each one is useful and each one can stop working, or change meaning, with any
 * update of the application it talks to. They are therefore off unless the
 * person running the Bridge turns them on, and everything built on them
 * degrades to a documented source or to "not available" when they are off.
 */
type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Follows the running Codex Desktop application over its local IPC pipe to
 * relay its approval prompts to the Watch (Windows). Off: Codex Desktop
 * approvals are answered on the desktop only.
 */
export const CODEX_DESKTOP_IPC_FLAG = "VIBECODING_ENABLE_CODEX_DESKTOP_IPC";

/**
 * Reads Claude Code's stored OAuth grant and queries the usage endpoint its own
 * `/usage` panel uses, to show subscription quota on the Watch. Off: the Watch
 * shows estimated spend from local logs when there is any, otherwise no figure.
 */
export const CLAUDE_OAUTH_USAGE_FLAG = "VIBECODING_ENABLE_CLAUDE_OAUTH_USAGE";

/** Only an explicit affirmative turns a feature on; anything else leaves it off. */
export function featureEnabled(name: string, environment: Environment = process.env): boolean {
  const value = environment[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}
