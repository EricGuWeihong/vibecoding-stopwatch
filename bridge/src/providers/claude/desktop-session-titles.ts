import { readdirSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

/**
 * Reads the titles Claude Desktop keeps for the Claude Code sessions it hosts.
 *
 * `claude agents --json` reports only the CLI nickname - "m5-stopwatch-8b" - which
 * is no help when the Watch list exists so the wearer can pick a conversation to
 * switch to. The desktop application stores a real title beside the CLI session id
 * it belongs to, so the two are joined on `cliSessionId`.
 *
 * This is a read of the application's own local state, never a write, and a
 * missing or unreadable store simply yields no titles.
 */

export function defaultClaudeDesktopSessionRoot(
  home: string = homedir(),
  targetPlatform: NodeJS.Platform = platform(),
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (targetPlatform === "win32") {
    return join(environment.LOCALAPPDATA ?? join(home, "AppData", "Local"),
      "Claude-3p", "claude-code-sessions");
  }
  return join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
}

/**
 * One conversation as Claude Desktop stores it.
 *
 * `desktopSessionId` is the application's own `local_<uuid>` handle; `cliSessionId`
 * is present only while a Claude Code CLI session is attached, and is the join key
 * back to `claude agents --json`.
 */
export interface ClaudeDesktopSession {
  readonly desktopSessionId: string;
  readonly cliSessionId: string | null;
  /** Optional route identity selected by a platform-specific discovery policy. */
  readonly navigationSessionId?: string;
  readonly title: string;
  readonly cwd: string | null;
  readonly lastActivityAt: string | null;
  readonly archived: boolean;
}

/** Claude Desktop writes these as decimal epoch-millisecond strings. */
function readEpochMillis(value: unknown): string | null {
  const millis = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  if (!Number.isFinite(millis) || millis <= 0) return null;
  const iso = new Date(millis);
  return Number.isNaN(iso.getTime()) ? null : iso.toISOString();
}

function readSession(path: string): ClaudeDesktopSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const desktopSessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  if (!/^local_[A-Za-z0-9-]{1,64}$/u.test(desktopSessionId)) return null;
  const title = typeof record.title === "string" ? record.title.replaceAll(/\s+/gu, " ").trim() : "";
  if (!title) return null;
  const cliSessionId = typeof record.cliSessionId === "string" && record.cliSessionId.trim()
    ? record.cliSessionId.trim() : null;
  return {
    desktopSessionId,
    cliSessionId,
    title,
    cwd: typeof record.cwd === "string" && record.cwd ? record.cwd : null,
    lastActivityAt: readEpochMillis(record.lastActivityAt) ?? readEpochMillis(record.lastFocusedAt),
    archived: record.isArchived === true,
  };
}

/**
 * Every conversation the desktop application knows about, including the ones no
 * CLI session is attached to - those never appear in `claude agents --json` at all.
 */
export function readClaudeDesktopSessions(
  root: string = defaultClaudeDesktopSessionRoot(),
): readonly ClaudeDesktopSession[] {
  const sessions: ClaudeDesktopSession[] = [];
  for (const path of jsonFilesIn(root)) {
    const session = readSession(path);
    if (session && !session.archived) sessions.push(session);
  }
  return sessions;
}

function readRecord(path: string): readonly [string, string] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.cliSessionId !== "string" || !record.cliSessionId.trim()) return null;
  if (typeof record.title !== "string") return null;
  const title = record.title.replaceAll(/\s+/g, " ").trim();
  if (!title) return null;
  return [record.cliSessionId, title];
}

function jsonFilesIn(directory: string): readonly string[] {
  try {
    return readdirSync(directory, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile() && entry.name.startsWith("local_") && entry.name.endsWith(".json"))
      .map((entry) => join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
}

export function readClaudeDesktopSessionTitles(
  root: string = defaultClaudeDesktopSessionRoot(),
): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  for (const path of jsonFilesIn(root)) {
    const record = readRecord(path);
    if (record) titles.set(record[0], record[1]);
  }
  return titles;
}
