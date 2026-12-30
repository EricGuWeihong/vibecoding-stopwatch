import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Names a Claude Code session by the first thing the wearer actually typed in it.
 *
 * A session hosted inside Claude Desktop has a real title stored beside it, but
 * one running in a terminal has only the CLI nickname - "m5-stopwatch-47" - which
 * is no use in a list whose whole purpose is choosing a conversation. The
 * transcript is the remaining source: its opening message is what the session is
 * about. This is a read of local files the CLI already wrote, never a write.
 *
 * Weaker than a real title, so it sits between the desktop title and the nickname
 * rather than replacing either.
 */

const MAX_TITLE = 72;
const MAX_SCAN_BYTES = 512 * 1024;
// A first message longer than this is a pasted document, not a title.
const MAX_LINE_BYTES = 128 * 1024;

/**
 * The first `MAX_SCAN_BYTES` of a transcript, as complete lines.
 *
 * A transcript grows without limit, and reading all of one to use its opening
 * lines made every discovery pass cost its full size. Only a fixed-size block
 * is read; a line cut off by the end of that block, or longer than
 * `MAX_LINE_BYTES`, is left out.
 */
function leadingLines(path: string): string[] {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const buffer = Buffer.allocUnsafe(MAX_SCAN_BYTES);
    let filled = 0;
    while (filled < buffer.length) {
      const read = readSync(descriptor, buffer, filled, buffer.length - filled, filled);
      if (read === 0) break;
      filled += read;
    }
    const block = buffer.subarray(0, filled);
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const newline = block.indexOf(10, start);
      // Without a terminator the last line is complete only if the file ended.
      const end = newline >= 0 ? newline : filled < buffer.length ? block.length : -1;
      if (end < 0) break;
      if (end - start <= MAX_LINE_BYTES) lines.push(block.toString("utf8", start, end));
      if (newline < 0) break;
      start = newline + 1;
    }
    return lines;
  } catch {
    return [];
  } finally {
    closeSync(descriptor);
  }
}

// A resumed session opens with a machine-written preamble. It is the same
// sentence in every such transcript, so it names nothing.
const CONTINUATION = /^This session is being continued from a previous conversation/i;

function firstTypedText(path: string): string | null {
  for (const line of leadingLines(path)) {
    if (!line.startsWith("{")) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== "object") continue;
    const entry = record as Record<string, unknown>;
    if (entry.type !== "user") continue;
    const message = entry.message as Record<string, unknown> | undefined;
    const content = message?.content;
    const blocks: string[] = typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((block) => {
            const typed = block as Record<string, unknown>;
            return typed?.type === "text" && typeof typed.text === "string" ? [typed.text] : [];
          })
        : [];
    for (const block of blocks) {
      // Slash commands, caveats and injected reminders are wrappers around the
      // session's plumbing, not things the wearer wrote.
      const stripped = block
        .replaceAll(/<(local-command-[a-z-]+|command-[a-z-]+|system-reminder)>[\s\S]*?<\/\1>/gu, " ")
        .replaceAll(/<[^>]*>/gu, " ");
      const text = stripped.replaceAll(/\s+/gu, " ").trim();
      if (text.length < 4 || CONTINUATION.test(text)) continue;
      return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 3)}...` : text;
    }
  }
  return null;
}

export function defaultClaudeTranscriptRoot(home: string = homedir()): string {
  return join(home, ".claude", "projects");
}

export function readClaudeTranscriptTitles(
  root: string = defaultClaudeTranscriptRoot(),
): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true, recursive: true });
  } catch {
    return titles;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const sessionId = entry.name.slice(0, -".jsonl".length);
    if (titles.has(sessionId)) continue;
    const title = firstTypedText(join(entry.parentPath, entry.name));
    if (title) titles.set(sessionId, title);
  }
  return titles;
}
