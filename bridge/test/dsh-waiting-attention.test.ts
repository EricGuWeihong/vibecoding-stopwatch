import assert from "node:assert/strict";
import test from "node:test";

import { DshCompanionClient, type DshCompanionHealth, type DshCompanionSessions } from "../src/providers/dsh/companion-client.ts";
import { discoverDshProviderSessions } from "../src/providers/dsh/provider-discovery.ts";
import { discoverCodexThreads } from "../src/providers/codex/session-discovery.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { parseWatchDataSnapshot, type WatchTaskRow } from "../../shared/watch-ui/index.ts";
import { TEST_COMPANION_TOKEN, withCompanionServer } from "./fixtures/dsh-companion-server.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const health: DshCompanionHealth = { protocolVersion: "2", applicationId: "deepseek-harness-desktop",
  status: "ready", rendererConnected: true, startedAt: new Date().toISOString() };

function sessionId(index: number): string {
  return `aaaaaaaa-bbbb-4ccc-8ddd-${String(index).padStart(12, "0")}`;
}

function listing(rows: Record<string, unknown>[]): DshCompanionSessions {
  return { protocolVersion: "2", applicationId: "deepseek-harness-desktop", ready: true,
    sampledAt: new Date().toISOString(),
    sessions: rows.map((row, index) => ({ sessionId: sessionId(index), title: `Task ${index}`, cwd: "C:/work",
      updatedAt: new Date(Date.now() - index * 1_000).toISOString(), execution: "idle", ...row })) as never };
}

async function served(body: unknown): Promise<DshCompanionSessions> {
  let result: DshCompanionSessions | undefined;
  await withCompanionServer({ handle: () => ({ body }) }, async (port) => {
    result = await new DshCompanionClient({ port, token: TEST_COMPANION_TOKEN }).sessions();
  });
  return result!;
}

test("companion client keeps known waiting reasons and drops unknown ones without failing the list", async () => {
  const result = await served(listing([
    { waiting: "question" }, { waiting: "plan-review" }, { waiting: "approval" }, { waiting: "input" },
    { waiting: "reply" }, { waiting: "something-new" }, { waiting: 7 }, {},
  ]));
  assert.deepEqual(result.sessions.map((row) => row.waiting),
    ["question", "plan-review", "approval", "input", "reply", undefined, undefined, undefined]);
  assert.equal(result.sessions.length, 8);
  assert.equal(Object.hasOwn(result.sessions[5]!, "waiting"), false, "unknown value is removed, not passed on");
});

test("DSH waiting maps to attention, task status and attention kind; no waiting keeps the old projection", async () => {
  const result = await discoverDshProviderSessions("pc", { companion: { health: async () => health,
    sessions: async () => listing([
      { waiting: "approval" }, { waiting: "question" }, { waiting: "plan-review" }, { waiting: "input" },
      { waiting: "reply" }, { execution: "running" }, { execution: "idle" },
    ]) }, onTiming: null });
  assert.equal(result.available, true);
  assert.deepEqual(result.sessions.map((session) => session.attention),
    ["needs_approval", "needs_user", "needs_user", "needs_user", "needs_user", "none", "none"]);
  assert.deepEqual(result.sessions.map((session) => session.execution),
    ["waiting", "waiting", "waiting", "waiting", "waiting", "running", "idle"]);
  assert.deepEqual(result.tasks.map((task) => task.status),
    ["attention", "attention", "attention", "attention", "attention", "running", "done"]);
  assert.deepEqual(result.tasks.map((task) => task.attentionKind),
    ["approval", "question", "question", "input", "completed", undefined, undefined]);
  assert.equal(Object.hasOwn(result.tasks[5]!, "attentionKind"), false);

  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(),
    sessions: result.sessions, tasks: result.tasks });
  assert.equal(snapshot.providers.dsh.attentionCount, 5);
  assert.ok(snapshot.tasks.some((task) => task.attentionKind === "completed"), "completed reaches the wire");
  assert.ok(snapshot.tasks.every((task) => task.attentionKind !== "reply"), "reply is no longer produced");
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
});

test("Codex waiting flags carry approval and input attention kinds; a system error is an error", async () => {
  const thread = (id: string, status: unknown) => ({ id, preview: id, name: null, updatedAt: 1_765_000_000, status, path: null });
  const result = await discoverCodexThreads({ request: async () => ({ nextCursor: null, data: [
    thread("a", { type: "active", activeFlags: ["waitingOnApproval"] }),
    thread("b", { type: "active", activeFlags: ["waitingOnUserInput"] }),
    thread("c", { type: "systemError" }),
    thread("d", { type: "idle" }),
  ] }) as never }, "mac");
  assert.deepEqual(result.tasks.map((task) => [task.status, task.attentionKind]),
    [["attention", "approval"], ["attention", "input"], ["attention", "error"], ["done", undefined]]);
  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: result.sessions,
    tasks: result.tasks });
  assert.deepEqual(snapshot.tasks.map((task) => task.attentionKind), ["approval", "input", "error", undefined]);
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
});

function row(index: number, provider: WatchTaskRow["provider"], status: WatchTaskRow["status"], hour: number): WatchTaskRow {
  return { id: `${provider}-${index}`, hostId: "pc", provider, sessionId: `${provider}-session-${index}`,
    title: `Task ${index}`, status, updatedAt: `2026-08-11T${String(hour).padStart(2, "0")}:00:00.000Z`,
    ...(status === "attention" ? { attentionKind: "question" as const } : {}) };
}

test("bounded tasks keep every attention row ahead of newer rows that need nothing", () => {
  const busy = Array.from({ length: 20 }, (_, index) => row(index, "codex", "running", 4 + index % 19));
  const waiting = [row(100, "dsh", "attention", 0), row(101, "dsh", "attention", 1), row(102, "claude", "attention", 2)];
  const snapshot = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [],
    tasks: [...busy, ...waiting] });
  assert.equal(snapshot.tasks.length, 16);
  for (const task of waiting) assert.ok(snapshot.tasks.some((candidate) => candidate.id === task.id), task.id);
  // Still ordered newest first on the wire.
  const times = snapshot.tasks.map((task) => Date.parse(task.updatedAt));
  assert.deepEqual(times, [...times].sort((left, right) => right - left));
  assert.equal(snapshot.tasks.find((task) => task.id === "dsh-100")?.attentionKind, "question");
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
});

test("more than 16 attention rows keep each provider's newest row, then the newest attention rows", () => {
  const waiting = Array.from({ length: 20 }, (_, index) => row(index, "dsh", "attention", index));
  const snapshot = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [],
    tasks: [...waiting, row(99, "codex", "running", 22)] });
  assert.equal(snapshot.tasks.length, 16);
  assert.ok(snapshot.tasks.some((task) => task.id === "codex-99"));
  assert.equal(snapshot.tasks.filter((task) => task.status === "attention").length, 15);
  assert.equal(snapshot.tasks.at(-1)?.id, "dsh-5");
});

test("a flood of newer DSH rows, attention or done, never pushes the Codex and Claude rows off the wire", () => {
  for (const status of ["attention", "done"] as const) {
    const dsh = Array.from({ length: 24 }, (_, index) => row(index, "dsh", status, 2 + index % 21));
    const snapshot = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [],
      tasks: [...dsh, row(1, "codex", "done", 0), row(2, "claude", "running", 1)] });
    assert.equal(snapshot.tasks.length, 16, status);
    assert.ok(snapshot.tasks.some((task) => task.id === "codex-1"), status);
    assert.ok(snapshot.tasks.some((task) => task.id === "claude-2"), status);
    assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
  }
});

test("attention rows outrank newer plain rows of the same provider once reservations are made", () => {
  const tasks = [
    ...Array.from({ length: 20 }, (_, index) => row(index, "codex", "done", 3 + index % 20)),
    row(50, "codex", "attention", 0), row(51, "codex", "attention", 1),
  ];
  const snapshot = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [], tasks });
  assert.ok(snapshot.tasks.some((task) => task.id === "codex-50"));
  assert.ok(snapshot.tasks.some((task) => task.id === "codex-51"));
});

test("attention rows do not displace the per-provider reservation when there is room", () => {
  const tasks = [
    ...Array.from({ length: 18 }, (_, index) => row(index, "codex", "done", 5 + index % 18)),
    row(50, "dsh", "attention", 1), row(51, "claude", "running", 0),
  ];
  const snapshot = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [], tasks });
  assert.ok(snapshot.tasks.some((task) => task.id === "dsh-50"));
  assert.ok(snapshot.tasks.some((task) => task.id === "claude-51"));
});

test("projection never sends an attention kind on a non-attention row or an unknown kind", () => {
  const snapshot = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [], tasks: [
    { ...row(1, "dsh", "running", 1), attentionKind: "question" },
    { ...row(2, "dsh", "attention", 2), attentionKind: "telepathy" as never },
  ] });
  assert.ok(snapshot.tasks.every((task) => !Object.hasOwn(task, "attentionKind")));
});

test("snapshot validation accepts attentionKind only as a known kind on an attention row", () => {
  const base = projectWatchDataSnapshot({ generatedAt: "2026-08-11T23:00:00.000Z", sessions: [],
    tasks: [row(1, "dsh", "attention", 1)] });
  assert.doesNotThrow(() => parseWatchDataSnapshot(base));
  for (const kind of ["approval", "question", "reply", "input", "completed", "error"]) {
    assert.doesNotThrow(() => parseWatchDataSnapshot({ ...base, tasks: [{ ...base.tasks[0], attentionKind: kind }] }));
  }
  assert.throws(() => parseWatchDataSnapshot({ ...base, tasks: [{ ...base.tasks[0], attentionKind: "plan-review" }] }), /tasks/u);
  assert.throws(() => parseWatchDataSnapshot({ ...base,
    tasks: [{ ...base.tasks[0], status: "running", attentionKind: "question" }] }), /tasks/u);
  const { attentionKind: _kind, ...plain } = base.tasks[0]!;
  assert.doesNotThrow(() => parseWatchDataSnapshot({ ...base, tasks: [plain] }));
});

test("sessions without waiting from an older Companion produce no attention", async () => {
  const result = await discoverDshProviderSessions("pc", { companion: { health: async () => health,
    sessions: async () => listing([{ sessionId: SESSION_ID }]) }, onTiming: null });
  assert.equal(result.sessions[0]?.attention, "none");
  assert.equal(result.tasks[0]?.status, "done");
});
