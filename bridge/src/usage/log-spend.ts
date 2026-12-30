/**
 * Shared plumbing for reading estimated spend out of local agent logs
 * (Codex rollouts, Claude Code transcripts).
 *
 * Those logs hold whole conversations. Collectors parse each line, keep only
 * numbers, model names, timestamps and de-duplication ids, and drop the line.
 * Reads are streamed and yield to the event loop regularly, because the Bridge
 * shares one event loop with voice uploads.
 */

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createZstdDecompress } from "node:zlib";

import { localDayKey, recentDayKeys } from "./daily-spend.ts";

export interface LogSpendResult {
  /** USD per local day inside the window. */
  readonly spend: Map<string, number>;
  /** Tokens on models with no known list price, counted as $0. */
  readonly unpricedTokens: number;
  readonly files: number;
}

const YIELD_EVERY_LINES = 2_000;

/**
 * Bounds on what one log file may cost to read.
 *
 * These files are written by other programs and nothing guarantees their
 * shape. A line with no end, or a small compressed file that expands without
 * end, would otherwise be buffered whole. A line longer than the limit is
 * skipped - its bytes are discarded as they arrive, never accumulated - and a
 * file is read only up to the total, counted after decompression.
 */
export const LOG_LINE_MAX_BYTES = 8 * 1024 * 1024;
export const LOG_FILE_MAX_BYTES = 512 * 1024 * 1024;

export interface JsonLineLimits {
  readonly maxLineBytes?: number;
  readonly maxFileBytes?: number;
}

export async function* readJsonLines(path: string, limits: JsonLineLimits = {}): AsyncGenerator<unknown> {
  const maxLineBytes = limits.maxLineBytes ?? LOG_LINE_MAX_BYTES;
  const maxFileBytes = limits.maxFileBytes ?? LOG_FILE_MAX_BYTES;
  const raw = createReadStream(path);
  const input = path.endsWith(".zst") ? raw.pipe(createZstdDecompress()) : raw;
  // A decompression error surfaces on the inner stream only; forward it so the
  // line loop rejects instead of hanging.
  if (input !== raw) raw.once("error", (error) => input.destroy(error));
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  /** Inside a line that already exceeded the limit: drop bytes until it ends. */
  let skipping = false;
  let total = 0;
  let count = 0;
  const parse = (line: Buffer): { readonly value: unknown } | null => {
    if (line.length === 0 || line[0] !== 123 /* { */) return null;
    try {
      return { value: JSON.parse(line.toString("utf8")) as unknown };
    } catch {
      // Partial final line of a log that is still being written.
      return null;
    }
  };
  try {
    for await (const piece of input) {
      const chunk = piece as Buffer;
      total += chunk.length;
      if (total > maxFileBytes) break;
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(10, start);
        if (newline < 0) {
          const rest = chunk.subarray(start);
          if (!skipping && rest.length > 0) {
            pendingBytes += rest.length;
            if (pendingBytes > maxLineBytes) {
              skipping = true;
              pending = [];
              pendingBytes = 0;
            } else pending.push(rest);
          }
          break;
        }
        if (skipping) {
          skipping = false;
        } else {
          const tail = chunk.subarray(start, newline);
          if (pendingBytes + tail.length <= maxLineBytes) {
            const parsed = parse(pending.length > 0 ? Buffer.concat([...pending, tail]) : tail);
            if (parsed) yield parsed.value;
          }
          pending = [];
          pendingBytes = 0;
        }
        count += 1;
        if (count % YIELD_EVERY_LINES === 0) await new Promise((resolve) => setImmediate(resolve));
        start = newline + 1;
      }
    }
    if (!skipping && pending.length > 0 && total <= maxFileBytes) {
      const parsed = parse(Buffer.concat(pending));
      if (parsed) yield parsed.value;
    }
  } finally {
    input.destroy();
    raw.destroy();
  }
}

export async function listFiles(root: string, accept: (name: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && accept(entry.name)) found.push(path);
    }
  };
  await walk(root);
  return found.sort();
}

export interface FileIdentity {
  readonly size: number;
  readonly mtimeMs: number;
}

export async function fileIdentity(path: string): Promise<FileIdentity | null> {
  try {
    const info = await stat(path);
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

/** Window bounds: local midnight `days - 1` days ago, through now. */
export function spendWindow(now: number, days: number): { readonly startMs: number; readonly dayKeys: ReadonlySet<string> } {
  const keys = recentDayKeys(now, days);
  const [year, month, day] = keys[0]!.split("-").map(Number) as [number, number, number];
  return { startMs: new Date(year, month - 1, day).getTime(), dayKeys: new Set(keys) };
}

export function addSpend(spend: Map<string, number>, time: number, usd: number): void {
  if (!(usd > 0)) return;
  const key = localDayKey(time);
  spend.set(key, (spend.get(key) ?? 0) + usd);
}

export const finiteCount = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
