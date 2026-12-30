import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  findLatestCodexLifecycleEvent,
  readCodexRolloutLifecycle,
} from "../src/providers/codex/rollout-lifecycle.ts";

const started = JSON.stringify({ type: "event_msg", payload: { type: "task_started" } });
const complete = JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } });

test("rollout lifecycle selects the newest explicit task boundary and ignores content text", () => {
  const misleading = JSON.stringify({ type: "response_item", payload: { text: '"type":"task_complete"' } });
  assert.equal(findLatestCodexLifecycleEvent(`${complete}\n${started}\n${misleading}\n`), "running");
  assert.equal(findLatestCodexLifecycleEvent(`${started}\n${complete}\n`), "terminal");
  assert.equal(findLatestCodexLifecycleEvent(`${started}\n{"type":"event_msg"`), "running");
});

test("rollout lifecycle reads and incrementally updates a live file tail, then rejects staleness", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-rollout-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = join(directory, "rollout.jsonl");
  const nowMs = Date.now();
  await writeFile(path, `${"x".repeat(70_000)}\n${started}\n`, "utf8");
  assert.equal(await readCodexRolloutLifecycle(path, nowMs), "running");
  const completeCut = Math.floor(complete.length / 2);
  await appendFile(path, complete.slice(0, completeCut), "utf8");
  assert.equal(await readCodexRolloutLifecycle(path, nowMs + 500), "running");
  await appendFile(path, `${complete.slice(completeCut)}\n`, "utf8");
  assert.equal(await readCodexRolloutLifecycle(path, nowMs + 1_000), "terminal");

  const stale = new Date(nowMs - 31 * 60 * 1_000);
  await utimes(path, stale, stale);
  assert.equal(await readCodexRolloutLifecycle(path, nowMs), "unknown");
  assert.equal(await readCodexRolloutLifecycle(join(directory, "missing.jsonl"), nowMs), "unknown");
});
