/**
 * Estimated Codex spend from local rollout logs.
 *
 * With an API key (API-key / gateway mode) the Codex App Server reports no rate-limit
 * windows and no usage buckets, so the rollouts are the only record: every
 * model response writes a `token_usage_record` (from 2026-09-14) whose usage
 * splits input into cached, cache-write and the rest. Older rollouts only carry
 * `event_msg/token_count`; those are used when a file has no usage records.
 *
 * Forked threads copy their parent's history into a new rollout, so records
 * are de-duplicated by response id across all files.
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

export function defaultCodexHome(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.CODEX_HOME && environment.CODEX_HOME.length > 0 ? environment.CODEX_HOME : join(homedir(), ".codex");
}

interface CodexCall {
  readonly time: number;
  readonly usd: number;
  readonly unpricedTokens: number;
}

interface ParsedRollout {
  readonly key: string;
  /** response id -> call; legacy token_count calls get synthetic per-file ids. */
  readonly calls: ReadonlyMap<string, CodexCall>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function priceUsage(model: string, usage: Record<string, unknown>, time: number): CodexCall {
  const input = finiteCount(usage.input_tokens);
  const cached = finiteCount(usage.cached_input_tokens);
  const cacheWrite = finiteCount(usage.cache_write_input_tokens);
  const output = finiteCount(usage.output_tokens); // includes reasoning_output_tokens
  const usd = estimateUsd(model, {
    input: Math.max(0, input - cached - cacheWrite),
    cacheRead: cached,
    cacheWrite,
    output,
  });
  return usd === null ? { time, usd: 0, unpricedTokens: input + output } : { time, usd, unpricedTokens: 0 };
}

async function parseRollout(path: string, windowStart: number): Promise<Map<string, CodexCall>> {
  const records = new Map<string, CodexCall>();
  const legacy = new Map<string, CodexCall>();
  let model = "";
  let lastTotal = "";
  let hasUsageRecords = false;
  for await (const line of readJsonLines(path)) {
    if (!isRecord(line)) continue;
    const payload = isRecord(line.payload) ? line.payload : null;
    if (!payload) continue;
    if (line.type === "turn_context") {
      if (typeof payload.model === "string") model = payload.model;
      continue;
    }
    const time = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
    if (line.type === "token_usage_record") {
      hasUsageRecords = true;
      if (!Number.isFinite(time) || time < windowStart) continue;
      if (typeof payload.response_id !== "string" || !isRecord(payload.usage)) continue;
      records.set(payload.response_id, priceUsage(model, payload.usage, time));
      continue;
    }
    if (line.type === "event_msg" && payload.type === "token_count" && isRecord(payload.info)) {
      const total = JSON.stringify(payload.info.total_token_usage ?? null);
      if (total === lastTotal) continue; // the same totals are re-emitted on idle events
      lastTotal = total;
      if (!Number.isFinite(time) || time < windowStart || !isRecord(payload.info.last_token_usage)) continue;
      legacy.set(`${path}#${legacy.size}`, priceUsage(model, payload.info.last_token_usage, time));
    }
  }
  // token_count repeats what token_usage_record already says; use it only for
  // rollouts written before usage records existed.
  return hasUsageRecords ? records : legacy;
}

export interface CodexRolloutSpendOptions {
  readonly now?: () => number;
  readonly codexHome?: string;
  readonly days?: number;
}

/** Re-parses only rollouts that are new or changed since the previous read. */
export class CodexRolloutSpendReader {
  readonly #now: () => number;
  readonly #home: string;
  readonly #days: number;
  #cache = new Map<string, ParsedRollout>();
  #parsedFiles = 0;

  constructor(options: CodexRolloutSpendOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#home = options.codexHome ?? defaultCodexHome();
    this.#days = options.days ?? 30;
  }

  /** Files parsed (not served from cache) across all reads; for tests and diagnostics. */
  get parsedFiles(): number {
    return this.#parsedFiles;
  }

  async read(): Promise<LogSpendResult> {
    const now = this.#now();
    const window = spendWindow(now, this.#days);
    const isRollout = (name: string) => /^rollout-.*\.jsonl(?:\.zst)?$/u.test(name);
    const files = [
      ...await listFiles(join(this.#home, "sessions"), isRollout),
      ...await listFiles(join(this.#home, "archived_sessions"), isRollout),
    ];
    const next = new Map<string, ParsedRollout>();
    for (const path of files) {
      const identity = await fileIdentity(path);
      // A rollout last written before the window cannot hold a record inside it.
      if (!identity || identity.mtimeMs < window.startMs) continue;
      // Calls before the window are dropped at parse time and the window only
      // moves forward, so a cached parse stays valid until the file changes.
      const key = `${identity.size}:${identity.mtimeMs}`;
      const cached = this.#cache.get(path);
      if (cached && cached.key === key) {
        next.set(path, cached);
        continue;
      }
      this.#parsedFiles += 1;
      next.set(path, { key, calls: await parseRollout(path, window.startMs) });
    }
    this.#cache = next;

    const seen = new Map<string, CodexCall>();
    for (const rollout of next.values()) {
      for (const [id, call] of rollout.calls) {
        if (call.time >= window.startMs && !seen.has(id)) seen.set(id, call);
      }
    }
    const spend = new Map<string, number>();
    let unpricedTokens = 0;
    for (const call of seen.values()) {
      addSpend(spend, call.time, call.usd);
      unpricedTokens += call.unpricedTokens;
    }
    return { spend, unpricedTokens, files: next.size };
  }
}
