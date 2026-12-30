/**
 * Reads daily spend from the DSH cost-meter plugin's ledger.
 *
 * The plugin already de-duplicates and prices every DSH call per local day and
 * writes ~/.dsh/storages/cost-meter/ledger.json by atomic replace. This reader
 * is strictly read-only: one readFile, gated on (mtime, size), never a held
 * handle and never a write in that directory. Only numbers and model names are
 * kept; the ledger's session titles are not read into the result.
 *
 * Calls to models the plugin has no price for are recorded at $0. Those are
 * priced here from public list prices, and only while the plugin still says $0,
 * so pricing them later in the plugin stops this fallback automatically.
 */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { DailySpend } from "./daily-spend.ts";
import { estimateUsd } from "./list-prices.ts";

export function defaultDshLedgerPath(environment: NodeJS.ProcessEnv = process.env): string {
  const home = environment.DSH_HOME && environment.DSH_HOME.length > 0 ? environment.DSH_HOME : join(homedir(), ".dsh");
  return join(home, "storages", "cost-meter", "ledger.json");
}

const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Pure projection of a parsed ledger into USD per day. */
export function dailySpendFromLedger(ledger: unknown): Map<string, number> {
  const spend = new Map<string, number>();
  if (!isRecord(ledger) || !isRecord(ledger.days)) return spend;
  for (const [day, entry] of Object.entries(ledger.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day) || !isRecord(entry)) continue;
    let total = 0;
    const byModel = isRecord(entry.byProviderModel) ? entry.byProviderModel : null;
    if (byModel) {
      for (const [model, usage] of Object.entries(byModel)) {
        if (!isRecord(usage)) continue;
        const cost = finite(usage.cost);
        const tokens = finite(usage.input) + finite(usage.cacheRead) + finite(usage.cacheWrite) + finite(usage.output);
        if (cost > 0 || tokens <= 0) {
          total += Math.max(0, cost);
          continue;
        }
        // The ledger's `input` is uncached input only; cacheWrite does not say
        // which TTL, so the short-TTL price is used and the figure stays an estimate.
        total += estimateUsd(model, {
          input: finite(usage.input),
          cacheRead: finite(usage.cacheRead),
          cacheWrite: finite(usage.cacheWrite),
          output: finite(usage.output),
        }) ?? 0;
      }
    } else {
      total = Math.max(0, finite(entry.cost));
    }
    if (total > 0) spend.set(day, total);
  }
  return spend;
}

export interface DshLedgerReaderOptions {
  readonly path?: string;
  readonly readFile?: (path: string) => Promise<string>;
  readonly stat?: (path: string) => Promise<{ readonly mtimeMs: number; readonly size: number }>;
}

/** Caches the last good parse; re-reads only when the file's (mtime, size) changes. */
export class DshLedgerReader {
  readonly #path: string;
  readonly #readFile: (path: string) => Promise<string>;
  readonly #stat: (path: string) => Promise<{ readonly mtimeMs: number; readonly size: number }>;
  #key = "";
  #last: DailySpend | null = null;

  constructor(options: DshLedgerReaderOptions = {}) {
    this.#path = options.path ?? defaultDshLedgerPath();
    this.#readFile = options.readFile ?? ((path) => readFile(path, "utf8"));
    this.#stat = options.stat ?? stat;
  }

  /**
   * Returns null when there is no ledger (cost-meter not installed: the DSH tab
   * keeps N/A). A ledger that exists but cannot be parsed rejects, and the
   * caller keeps the previous figures.
   */
  async read(): Promise<DailySpend | null> {
    let info;
    try {
      info = await this.#stat(this.#path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const key = `${info.mtimeMs}:${info.size}`;
    if (key === this.#key && this.#last) return this.#last;
    const parsed: unknown = JSON.parse(await this.#readFile(this.#path));
    this.#last = dailySpendFromLedger(parsed);
    this.#key = key;
    return this.#last;
  }
}
