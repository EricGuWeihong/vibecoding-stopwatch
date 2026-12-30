/**
 * Estimated Claude Code / Claude Desktop (3P) spend from local transcripts.
 *
 * Each assistant message carries `message.usage`; streaming writes the same
 * message several times with a growing output count, so records are keyed by
 * (message.id, requestId) and the largest output wins. `input_tokens` excludes
 * cache reads and writes. Cache writes split into 5-minute and 1-hour TTLs when
 * the transcript says so.
 *
 * Transcript mtimes are rewritten in bulk by the desktop app, so neither
 * window filtering nor change detection may use them: the cache key is the file
 * size, and window membership comes from each record's own timestamp.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { estimateUsd } from "./list-prices.ts";
import {
  addSpend,
  fileIdentity,
  finiteCount,
  listFiles,
  readJsonLines,
  spendWindow,
  type LogSpendResult,
} from "./log-spend.ts";

export function defaultClaudeConfigDir(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.CLAUDE_CONFIG_DIR && environment.CLAUDE_CONFIG_DIR.length > 0
    ? environment.CLAUDE_CONFIG_DIR : join(homedir(), ".claude");
}

interface ClaudeCall {
  readonly time: number;
  readonly model: string;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWriteLong: number;
  readonly output: number;
}

interface ParsedTranscript {
  readonly key: string;
  readonly calls: ReadonlyMap<string, ClaudeCall>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function parseTranscript(path: string, windowStart: number): Promise<Map<string, ClaudeCall>> {
  const calls = new Map<string, ClaudeCall>();
  for await (const line of readJsonLines(path)) {
    if (!isRecord(line) || line.type !== "assistant" || line.isApiErrorMessage === true) continue;
    const message = isRecord(line.message) ? line.message : null;
    if (!message || !isRecord(message.usage) || typeof message.model !== "string" ||
        message.model === "<synthetic>") continue;
    const time = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
    if (!Number.isFinite(time) || time < windowStart) continue;
    const usage = message.usage;
    const creation = isRecord(usage.cache_creation) ? usage.cache_creation : null;
    const writeTotal = finiteCount(usage.cache_creation_input_tokens);
    const writeLong = creation ? Math.min(writeTotal, finiteCount(creation.ephemeral_1h_input_tokens)) : 0;
    const call: ClaudeCall = {
      time,
      model: message.model,
      input: finiteCount(usage.input_tokens),
      cacheRead: finiteCount(usage.cache_read_input_tokens),
      cacheWrite: writeTotal - writeLong,
      cacheWriteLong: writeLong,
      output: finiteCount(usage.output_tokens),
    };
    const id = `${typeof message.id === "string" ? message.id : ""}|${typeof line.requestId === "string" ? line.requestId : ""}`;
    const previous = calls.get(id);
    if (!previous || call.output >= previous.output) calls.set(id, call);
  }
  return calls;
}

export interface ClaudeCodeSpendOptions {
  readonly now?: () => number;
  readonly configDir?: string;
  readonly days?: number;
}

/** Re-parses only transcripts whose size changed since the previous read. */
export class ClaudeCodeSpendReader {
  readonly #now: () => number;
  readonly #configDir: string;
  readonly #days: number;
  #cache = new Map<string, ParsedTranscript>();
  #parsedFiles = 0;

  constructor(options: ClaudeCodeSpendOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#configDir = options.configDir ?? defaultClaudeConfigDir();
    this.#days = options.days ?? 30;
  }

  get parsedFiles(): number {
    return this.#parsedFiles;
  }

  async read(): Promise<LogSpendResult> {
    const window = spendWindow(this.#now(), this.#days);
    const files = await listFiles(join(this.#configDir, "projects"), (name) => name.endsWith(".jsonl"));
    const next = new Map<string, ParsedTranscript>();
    for (const path of files) {
      const identity = await fileIdentity(path);
      if (!identity) continue;
      const key = String(identity.size);
      const cached = this.#cache.get(path);
      if (cached && cached.key === key) {
        next.set(path, cached);
        continue;
      }
      this.#parsedFiles += 1;
      next.set(path, { key, calls: await parseTranscript(path, window.startMs) });
    }
    this.#cache = next;

    // Sidechain and resumed transcripts can repeat a message; keep the largest.
    const merged = new Map<string, ClaudeCall>();
    for (const transcript of next.values()) {
      for (const [id, call] of transcript.calls) {
        if (call.time < window.startMs) continue;
        const previous = merged.get(id);
        if (!previous || call.output >= previous.output) merged.set(id, call);
      }
    }
    const spend = new Map<string, number>();
    let unpricedTokens = 0;
    for (const call of merged.values()) {
      const usd = estimateUsd(call.model, call);
      if (usd === null) unpricedTokens += call.input + call.cacheRead + call.cacheWrite + call.cacheWriteLong + call.output;
      else addSpend(spend, call.time, usd);
    }
    return { spend, unpricedTokens, files: next.size };
  }
}
