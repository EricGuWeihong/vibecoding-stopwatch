/**
 * Makes a string that came from outside the Bridge safe to put on a log line.
 *
 * Log lines are one record each, and several of them carry text supplied by a
 * peer: a Watch field, a helper's error, a provider's message. A raw CR/LF in
 * one of those forges the next record, and an escape sequence can rewrite what
 * a terminal shows. Every control character is therefore rendered visibly, and
 * the text is bounded so one field cannot flood the log.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu;

export function logText(value: unknown, maxLength = 200): string {
  const text = typeof value === "string" ? value : String(value);
  const bounded = Array.from(text).slice(0, Math.max(1, maxLength)).join("");
  const escaped = bounded.replace(UNSAFE,
    (character) => `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`);
  return bounded.length < text.length ? `${escaped}...` : escaped;
}

export interface ThrottledLogOptions {
  /** Lines written per window before the rest are only counted. */
  readonly burst?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

/**
 * A log writer for lines a peer can cause at will - a rejected exchange, a
 * failed handshake. Past a burst it stops writing and only counts, then reports
 * the count once the window has passed, so a flood of bad requests cannot fill
 * the disk or push the useful lines out of a rotated log.
 */
export function createThrottledLog(
  write: (line: string) => void,
  label: string,
  options: ThrottledLogOptions = {},
): (line: string) => void {
  const burst = options.burst ?? 20;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  let windowStartedAt = Number.NEGATIVE_INFINITY;
  let written = 0;
  let suppressed = 0;
  return (line) => {
    const at = now();
    if (at - windowStartedAt >= windowMs) {
      if (suppressed > 0) write(`VibeCoding ${label}: ${suppressed} further line(s) not logged\n`);
      windowStartedAt = at;
      written = 0;
      suppressed = 0;
    }
    if (written < burst) {
      written += 1;
      write(line);
    } else {
      suppressed += 1;
    }
  };
}

/**
 * Logs a value only when it is one of a known set of words, and a fixed
 * placeholder otherwise. Used where a peer chooses the value: the log then says
 * which expected case occurred and nothing a peer could have written into it.
 */
export function logEnum<T extends string>(value: unknown, allowed: readonly T[]): T | "invalid" {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : "invalid";
}
