import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";

import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";
import { ClaudeCodeSpendReader } from "../src/usage/claude-code-spend.ts";
import { CodexRolloutSpendReader } from "../src/usage/codex-rollout-spend.ts";
import {
  dayLevel,
  DEFAULT_SPEND_THRESHOLDS,
  formatUsd,
  localDayKey,
  projectSpendRails,
  recentDayKeys,
  toneFor,
} from "../src/usage/daily-spend.ts";
import { dailySpendFromLedger, DshLedgerReader } from "../src/usage/dsh-cost-ledger.ts";
import { canonicalModel, estimateUsd } from "../src/usage/list-prices.ts";
import { createLocalSpendDiscovery } from "../src/usage/local-spend-discovery.ts";
import { parseWatchDataSnapshot } from "../../shared/watch-ui/snapshot.ts";

// Local noon on a fixed date keeps every day key deterministic in any timezone.
const NOW = new Date(2026, 11, 4, 12).getTime();
const DAY = 24 * 60 * 60 * 1000;
const isoDaysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

async function scratch(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-spend-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("list prices accept both id spellings and price uncached input separately", () => {
  assert.equal(canonicalModel("gateway-anthropic:claude-opus-5.5"), "claude-opus-5-5");
  assert.equal(canonicalModel("GPT-6.2-sol"), "gpt-6.2-sol");
  // 1M of each bucket on Opus 5.5: 4 + 0.2 + 5 + 8 + 20.
  assert.equal(estimateUsd("claude-opus-5-5", {
    input: 1e6, cacheRead: 1e6, cacheWrite: 1e6, cacheWriteLong: 1e6, output: 1e6,
  }), 37.2);
  assert.equal(estimateUsd("no-such-model", { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }), null);
});

test("spend formatting fits the rail and stays at two significant figures", () => {
  assert.deepEqual([0, 5.8, 286.4, 1_432.1, 9_949, 12_345, 2_500_000].map(formatUsd),
    ["$0", "$5.80", "$286", "$1.4K", "$9.9K", "$12K", "$2.5M"]);
  assert.equal(toneFor(1_499, 1_500, 2_500), 1);
  assert.equal(toneFor(1_500, 1_500, 2_500), 2);
  assert.equal(toneFor(2_500, 1_500, 2_500), 3);
  // Weekly lines 1,500 / 2,500 give daily paces of ~214 / ~357.
  assert.deepEqual([0, 10, 90, 220, 360].map((usd) => dayLevel(usd, DEFAULT_SPEND_THRESHOLDS)), [0, 1, 2, 3, 4]);
});

test("spend rails use the last 30 and 7 local days including today and pass snapshot validation", () => {
  const days = recentDayKeys(NOW, 31);
  const spend = new Map<string, number>([
    [days[0]!, 9_999], // 31 days ago: outside both windows
    [days[1]!, 1_000],
    [days[24]!, 400], // 6 days ago: the oldest day of the week window
    [days[30]!, 286.4], // today
  ]);
  const rails = projectSpendRails(spend, { now: NOW, sampledAt: isoDaysAgo(0) });
  assert.equal(days[30], localDayKey(NOW));
  assert.deepEqual(rails.left, {
    mode: "remaining", label: "30 DAYS", remainingRatio: 0.17, valueText: "$1.7K EST",
    sampledAt: isoDaysAgo(0), tone: 1,
  });
  assert.equal(rails.right.mode, "daily");
  if (rails.right.mode !== "daily") return;
  assert.deepEqual(rails.right.levels, [4, 0, 0, 0, 0, 0, 3]);
  assert.equal(rails.right.valueText, "$686 EST");
  assert.equal(rails.right.detailText, "TODAY $286");

  const stale = projectSpendRails(spend, { now: NOW, sampledAt: isoDaysAgo(0), staleText: "STALE 2H" });
  assert.equal(stale.left.resetText, "STALE 2H");
});

test("DSH ledger: plugin cost wins, $0 rows with tokens fall back to list price, titles are ignored", async (t) => {
  const ledger = {
    days: {
      "2026-12-03": {
        cost: 10, sessions: [{ title: "secret project" }],
        byProviderModel: {
          "gateway-anthropic:claude-opus-5-5": { cost: 10, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          "gateway-anthropic:claude-fable-5-2": { cost: 0, input: 0, output: 1e6, cacheRead: 0, cacheWrite: 0 },
          "gateway-openai:unknown-model": { cost: 0, input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
          "gateway-openai:gpt-6.2-sol": { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
      "not-a-day": { cost: 99 },
    },
  };
  assert.deepEqual([...dailySpendFromLedger(ledger)], [["2026-12-03", 50]]);

  const path = join(await scratch(t), "ledger.json");
  await writeFile(path, JSON.stringify(ledger));
  let reads = 0;
  const reader = new DshLedgerReader({ path, readFile: async (file) => {
    reads += 1;
    const { readFile } = await import("node:fs/promises");
    return readFile(file, "utf8");
  } });
  assert.equal((await reader.read())?.get("2026-12-03"), 50);
  await reader.read();
  assert.equal(reads, 1, "unchanged (mtime, size) is served from cache");
});

test("Codex rollouts: de-duplicated by response id across files, cached input subtracted, legacy only as fallback", async (t) => {
  const home = await scratch(t);
  const dayDir = join(home, "sessions", "2026", "12", "03");
  await mkdir(dayDir, { recursive: true });
  await mkdir(join(home, "archived_sessions"), { recursive: true });
  const usage = (responseId: string, days: number) => ({
    timestamp: isoDaysAgo(days), type: "token_usage_record",
    payload: { response_id: responseId, usage: {
      input_tokens: 1_000_000, cached_input_tokens: 600_000, cache_write_input_tokens: 300_000,
      output_tokens: 100_000, reasoning_output_tokens: 50_000, total_tokens: 1_100_000,
    } },
  });
  const context = { timestamp: isoDaysAgo(1), type: "turn_context", payload: { model: "gpt-6.1-sol" } };
  const lines = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await writeFile(join(dayDir, "rollout-a.jsonl.zst"), zstdCompressSync(Buffer.from(lines([
    context, usage("resp-1", 1), usage("resp-old", 40),
    // A token_count in a file that has usage records must not be added again.
    { timestamp: isoDaysAgo(1), type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 1 }, last_token_usage: { input_tokens: 9e9, output_tokens: 9e9 } } } },
  ]))));
  // A fork repeats its parent's records.
  await writeFile(join(dayDir, "rollout-b.jsonl"), lines([context, usage("resp-1", 1), usage("resp-2", 0)]));
  await writeFile(join(home, "archived_sessions", "rollout-legacy.jsonl"), lines([
    { timestamp: isoDaysAgo(2), type: "turn_context", payload: { model: "mystery-model" } },
    { timestamp: isoDaysAgo(2), type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 10 }, last_token_usage: { input_tokens: 10, output_tokens: 5 } } } },
    { timestamp: isoDaysAgo(2), type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 10 }, last_token_usage: { input_tokens: 10, output_tokens: 5 } } } },
  ]));
  const reader = new CodexRolloutSpendReader({ codexHome: home, now: () => NOW });
  const first = await reader.read();
  // Per call: 100K uncached x $2 + 600K cached x $0.1 + 300K write x $2.5 + 100K out x $10 = $2.01.
  const perCall = 0.2 + 0.06 + 0.75 + 1.0;
  assert.equal(first.files, 3);
  assert.equal(Math.round((first.spend.get(localDayKey(NOW - DAY)) ?? 0) * 1e6), Math.round(perCall * 1e6));
  assert.equal(Math.round((first.spend.get(localDayKey(NOW)) ?? 0) * 1e6), Math.round(perCall * 1e6));
  assert.equal(first.unpricedTokens, 15, "the legacy call on an unknown model is counted once and priced at $0");

  const parsed = reader.parsedFiles;
  await reader.read();
  assert.equal(reader.parsedFiles, parsed, "unchanged rollouts are not parsed again");

  // A rollout last written before the window is skipped without being opened.
  const old = join(home, "archived_sessions", "rollout-ancient.jsonl");
  await writeFile(old, lines([context, usage("resp-ancient", 45)]));
  await utimes(old, new Date(NOW - 45 * DAY), new Date(NOW - 45 * DAY));
  assert.equal((await reader.read()).files, 3);
});

test("Claude transcripts: the largest streamed copy wins, 1h cache writes priced apart, window from record time", async (t) => {
  const configDir = await scratch(t);
  const project = join(configDir, "projects", "C--work");
  await mkdir(project, { recursive: true });
  const message = (output: number, days: number, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: "assistant", timestamp: isoDaysAgo(days), requestId: "req-1",
    message: { id: "msg-1", model: "claude-opus-5-5", usage: {
      input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000,
      cache_creation: { ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 600_000 },
      output_tokens: output,
    } },
    ...extra,
  });
  await writeFile(join(project, "a.jsonl"), [
    message(10, 1), message(1_000_000, 1),
    JSON.stringify({ type: "assistant", timestamp: isoDaysAgo(1), requestId: "r2",
      message: { id: "m2", model: "<synthetic>", usage: { input_tokens: 5, output_tokens: 5 } } }),
    JSON.stringify({ type: "assistant", timestamp: isoDaysAgo(40), requestId: "r3",
      message: { id: "m3", model: "claude-opus-5-5", usage: { input_tokens: 9e9, output_tokens: 9e9 } } }),
    JSON.stringify({ type: "user", timestamp: isoDaysAgo(1), message: { content: "not usage" } }),
  ].join("\n") + "\n");
  const reader = new ClaudeCodeSpendReader({ configDir, now: () => NOW });
  const result = await reader.read();
  // 1M input x $4 + 400K x $5 + 600K x $8 + 1M output x $20 = $30.80.
  assert.equal(Math.round((result.spend.get(localDayKey(NOW - DAY)) ?? 0) * 100), 3080);
  assert.equal([...result.spend.values()].length, 1);

  const parsed = reader.parsedFiles;
  // The desktop app rewrites transcript mtimes in bulk; that alone must not cause a re-parse.
  await utimes(join(project, "a.jsonl"), new Date(), new Date());
  await reader.read();
  assert.equal(reader.parsedFiles, parsed);
});

test("local spend discovery isolates a failing provider", async () => {
  const errors: string[] = [];
  const discover = createLocalSpendDiscovery({
    dsh: { read: async () => new Map([["2026-12-04", 3]]) },
    codex: { read: async () => { throw new Error("broken rollout"); } },
    claude: { read: async () => ({ spend: new Map() }) },
    onError: (provider) => errors.push(provider),
  });
  const result = await discover();
  assert.deepEqual(Object.keys(result).sort(), ["claude", "dsh"]);
  assert.deepEqual(errors, ["codex"]);
});

test("snapshot shows spend only where no subscription quota exists, and spend never blocks a load", async () => {
  let now = NOW;
  let release: (() => void) | undefined;
  const source = new LiveWatchSnapshotSource({
    now: () => now,
    discoverQuota: async () => ({
      left: { mode: "remaining", label: "WEEK", remainingRatio: 0.42, valueText: "42% LEFT", sampledAt: isoDaysAgo(0) },
      right: { mode: "unavailable", label: "MONTH", valueText: "N/A", sampledAt: null },
    }),
    discoverClaudeQuota: async () => { throw new Error("no subscription"); },
    discoverPet: async () => null,
    discoverSessions: async () => ({ sampledAt: isoDaysAgo(0), providers: [], sessions: [], tasks: [] }),
    discoverSpend: () => new Promise((resolve) => {
      release = () => resolve({
        codex: new Map([[localDayKey(NOW), 5]]),
        claude: new Map(),
        dsh: new Map([[localDayKey(NOW), 286.4]]),
      });
    }),
  });
  const first = await source.load();
  assert.equal(first.providers.dsh.leftQuota.mode, "unavailable", "the first load does not wait for spend");
  release!();
  await new Promise((resolve) => setImmediate(resolve));
  now += 10_000;
  const second = await source.load();
  assert.equal(second.providers.codex.leftQuota.valueText, "42% LEFT", "a real quota is kept");
  assert.equal(second.providers.dsh.leftQuota.valueText, "$286 EST");
  assert.equal(second.providers.dsh.rightQuota.mode, "daily");
  assert.equal(second.providers.claude.leftQuota.valueText, "$0 EST");
  assert.ok(parseWatchDataSnapshot(JSON.parse(JSON.stringify(second))), "the wire snapshot still validates");
});

test("a personal subscription keeps its quota rails; spend fills only providers without one", async () => {
  // Personal machine: Codex (ChatGPT plan) and Claude (Pro/Max) report real
  // windows, so both keep them even though their local logs also yield spend.
  // DSH has no subscription quota and always shows its ledger estimate.
  let now = NOW;
  const remaining = (label: string, ratio: number) => ({
    mode: "remaining" as const, label, remainingRatio: ratio, valueText: `${Math.round(ratio * 100)}% LEFT`,
    sampledAt: isoDaysAgo(0),
  });
  const source = new LiveWatchSnapshotSource({
    now: () => now,
    discoverQuota: async () => ({ left: remaining("5H", 0.8), right: remaining("WEEK", 0.6) }),
    discoverClaudeQuota: async () => ({ left: remaining("5H", 0.5), right: remaining("WEEK", 0.3) }),
    discoverPet: async () => null,
    discoverSessions: async () => ({ sampledAt: isoDaysAgo(0), providers: [], sessions: [], tasks: [] }),
    discoverSpend: async () => ({
      codex: new Map([[localDayKey(NOW), 50]]),
      claude: new Map([[localDayKey(NOW), 70]]),
      dsh: new Map([[localDayKey(NOW), 12]]),
    }),
  });
  await source.load();
  await new Promise((resolve) => setImmediate(resolve));
  now += 10_000;
  const snapshot = await source.load();
  assert.equal(snapshot.providers.codex.leftQuota.valueText, "80% LEFT");
  assert.equal(snapshot.providers.codex.rightQuota.valueText, "60% LEFT");
  assert.equal(snapshot.providers.claude.leftQuota.valueText, "50% LEFT");
  assert.equal(snapshot.providers.claude.leftQuota.tone, undefined, "subscription rails keep the provider colour");
  assert.equal(snapshot.providers.dsh.leftQuota.valueText, "$12 EST");
  assert.ok(parseWatchDataSnapshot(JSON.parse(JSON.stringify(snapshot))));
});

test("a machine without the cost-meter ledger keeps the DSH rails at N/A without errors", async (t) => {
  const reader = new DshLedgerReader({ path: join(await scratch(t), "missing", "ledger.json") });
  assert.equal(await reader.read(), null);
  const errors: string[] = [];
  const result = await createLocalSpendDiscovery({ dsh: reader, onError: (provider) => errors.push(provider) })();
  assert.deepEqual(result, {});
  assert.deepEqual(errors, []);
});
