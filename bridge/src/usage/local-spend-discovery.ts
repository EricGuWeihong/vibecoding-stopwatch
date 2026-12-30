/**
 * Builds the Bridge's spend source: DSH from the cost-meter ledger, Codex and
 * Claude from their local logs. Each provider is read independently, so one
 * unreadable source leaves the others (and its own previous figures) intact.
 */

import type { ProviderId } from "../domain/session.ts";
import { ClaudeCodeSpendReader } from "./claude-code-spend.ts";
import { CodexRolloutSpendReader } from "./codex-rollout-spend.ts";
import type { DailySpend } from "./daily-spend.ts";
import { DshLedgerReader } from "./dsh-cost-ledger.ts";
import { logText } from "../runtime/log-text.ts";

export interface LocalSpendSources {
  readonly dsh?: { read(): Promise<DailySpend | null> };
  readonly codex?: { read(): Promise<{ readonly spend: DailySpend }> };
  readonly claude?: { read(): Promise<{ readonly spend: DailySpend }> };
  readonly onError?: (provider: ProviderId, error: unknown) => void;
}

export function createLocalSpendDiscovery(
  sources: LocalSpendSources = {
    dsh: new DshLedgerReader(),
    codex: new CodexRolloutSpendReader(),
    claude: new ClaudeCodeSpendReader(),
  },
): () => Promise<Partial<Record<ProviderId, DailySpend>>> {
  const report = sources.onError ?? ((provider: ProviderId, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`VibeCoding spend ${provider} unavailable: ${logText(message, 160)}\n`);
  });
  return async () => {
    const result: Partial<Record<ProviderId, DailySpend>> = {};
    // Sequential on purpose: the readers stream large files, and running them
    // together would only lengthen the worst event-loop stall.
    if (sources.dsh) {
      try {
        const spend = await sources.dsh.read();
        if (spend) result.dsh = spend;
      } catch (error) { report("dsh", error); }
    }
    if (sources.codex) {
      try { result.codex = (await sources.codex.read()).spend; } catch (error) { report("codex", error); }
    }
    if (sources.claude) {
      try { result.claude = (await sources.claude.read()).spend; } catch (error) { report("claude", error); }
    }
    return result;
  };
}
