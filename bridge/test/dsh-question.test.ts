import assert from "node:assert/strict";
import test from "node:test";

import {
  DshQuestionAdapter,
  DshQuestionClient,
  DshQuestionRejectedError,
  DshQuestionUnsupportedError,
  type DshQuestionAnswer,
  type DshQuestionObservation,
  type DshQuestionSpec,
  type DshQuestionTransport,
} from "../src/providers/dsh/question-adapter.ts";
import { projectWatchQuestion, questionContentHash, questionDefaults } from "../src/ui/watch-question.ts";
import { watchCanRender, watchFontTest } from "../src/ui/watch-font.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { BRIDGE_PROTOCOL_VERSION, isMutatingWatchCommand, isWatchCommand, type WatchCommand } from "../src/protocol/watch-command.ts";
import { RuntimeCommandRouter } from "../src/runtime/command-router.ts";
import { canonicalizeBridgeJson } from "../src/protocol/bridge-envelope.ts";
import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";
import { refreshesSnapshotLocally, shouldInvalidateSnapshot } from "../src/runtime/snapshot-invalidation.ts";
import { parseWatchDataSnapshot, type WatchQuestionPrompt, type WatchTaskRow } from "../../shared/watch-ui/index.ts";
import { TEST_COMPANION_TOKEN, withCompanionServer, type FakeCompanionRequest } from "./fixtures/dsh-companion-server.ts";

const HOST = "work-pc";
const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";
const TOKEN = TEST_COMPANION_TOKEN;

function spec(overrides: Partial<DshQuestionSpec> = {}): DshQuestionSpec {
  return { id: "q1", question: "选择部署环境？", header: "环境", multiSelect: false,
    options: [{ label: "Staging (Recommended)", description: "safe" }, { label: "Production" }], ...overrides };
}

function observation(overrides: Partial<DshQuestionObservation> = {}, sessionId = SESSION): DshQuestionObservation {
  return { observationId: "obs-1", requestId: `question:${sessionId.slice(-4)}`, sessionId, rendererId: "renderer-1",
    generation: 1, expiresAt: new Date(Date.now() + 30_000).toISOString(), kind: "question", answerable: true,
    questions: [spec()], context: JSON.stringify({ sessionId, requestId: "question:1" }), ...overrides };
}

function task(sessionId = SESSION, overrides: Partial<WatchTaskRow> = {}): WatchTaskRow {
  return { id: `dsh:${sessionId}`, hostId: HOST, provider: "dsh", sessionId, title: "部署任务", status: "attention",
    attentionKind: "question", updatedAt: new Date().toISOString(), ...overrides };
}

class FakeTransport implements DshQuestionTransport {
  current = new Map<string, DshQuestionObservation | null>([[SESSION, observation()]]);
  observeError: Error | null = null;
  respondError: Error | null = null;
  observed: string[] = [];
  responded: { observation: DshQuestionObservation; commandId: string; answers: readonly DshQuestionAnswer[] }[] = [];
  async observe(sessionId: string) {
    this.observed.push(sessionId);
    if (this.observeError) throw this.observeError;
    return structuredClone(this.current.get(sessionId) ?? null);
  }
  async respond(observation: DshQuestionObservation, commandId: string, answers: readonly DshQuestionAnswer[]) {
    this.responded.push({ observation, commandId, answers });
    if (this.respondError) throw this.respondError;
    this.current.set(observation.sessionId, null);
  }
}

function answerCommand(prompt: WatchQuestionPrompt | null, answers: number[][], overrides: Record<string, unknown> = {}) {
  return { protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "command-17-9", createdAt: new Date().toISOString(),
    target: { hostId: HOST, provider: "dsh", sessionId: prompt?.sessionId ?? SESSION, leaseEpoch: 17 },
    action: "question.answer", requestId: prompt?.requestId ?? "missing", answers, ...overrides,
  } as Extract<WatchCommand, { action: "question.answer" }>;
}

async function fixture(transport = new FakeTransport(), now = () => Date.now()) {
  const adapter = new DshQuestionAdapter(HOST, transport, { now, log: () => undefined });
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  return { transport, adapter };
}

// ---------------------------------------------------------------- font

test("watch font covers printable ASCII, GB2312 level 1 and the bundled punctuation only", () => {
  assert.equal(watchFontTest.glyphCount(), 3755 + 20);
  assert.equal(watchCanRender("Deploy to staging? (y/n) ~`{}"), true);
  assert.equal(watchCanRender("选择部署环境，确认吗？“是”…《》【】—·、。！（）：；"), true);
  assert.equal(watchCanRender("龘"), false, "GB2312 level 2 / outside the font");
  assert.equal(watchCanRender("鑫"), false, "level 2 common-ish character is still missing");
  assert.equal(watchCanRender("emoji 🚀"), false);
  assert.equal(watchCanRender("tab\tchar"), false);
  assert.equal(watchCanRender("全角空格\u3000"), false);
  assert.equal(watchCanRender("café"), false);
});

// ---------------------------------------------------------------- projection

test("answerable projection strips the recommended suffix and follows DSH default rules", () => {
  const prompt = projectWatchQuestion(observation({ questions: [
    spec(),
    spec({ id: "q2", question: "Pick checks", header: undefined, multiSelect: true, options: [
      { label: "Lint" }, { label: "Unit (Recommended)" }, { label: "E2E (recommended)" }] }),
    spec({ id: "q3", question: "Single without first recommended", header: undefined,
      options: [{ label: "A" }, { label: "B (Recommended)" }] }),
  ] }), { hostId: HOST, title: "部署任务" });
  assert.deepEqual(prompt, {
    requestId: `question:eeee#${questionContentHash(prompt.items!)}`, provider: "dsh", hostId: HOST, sessionId: SESSION, title: "部署任务", answerable: true,
    items: [
      { id: "q1", text: "选择部署环境？", header: "环境", multi: false, options: ["Staging", "Production"], defaults: [0] },
      { id: "q2", text: "Pick checks", multi: true, options: ["Lint", "Unit", "E2E"], defaults: [1, 2] },
      { id: "q3", text: "Single without first recommended", multi: false, options: ["A", "B"], defaults: [] },
    ],
  });
  assert.deepEqual(questionDefaults(["A (Recommended)", "B (Recommended)"], false), [0]);
  assert.deepEqual(questionDefaults(["A", "B"], true), []);
  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [], question: prompt });
  assert.deepEqual(parseWatchDataSnapshot(snapshot).question, prompt);
});

const unanswerableCases: [string, Partial<DshQuestionObservation>][] = [
  ["companion says not answerable", { answerable: false }],
  ["no questions", { questions: [] }],
  ["more than four questions", { questions: [1, 2, 3, 4, 5].map((index) => spec({ id: `q${index}` })) }],
  ["no options", { questions: [spec({ options: [] })] }],
  ["more than four options", { questions: [spec({ options: [1, 2, 3, 4, 5].map((index) => ({ label: `O${index}` })) })] }],
  ["question text mostly outside the font", { questions: [spec({ question: "鑫鑫鑫鑫好" })] }],
  ["an option that is only emoji", { questions: [spec({ options: [{ label: "🚀" }, { label: "B" }] })] }],
  ["empty question text", { questions: [spec({ question: "  " })] }],
  ["options identical after suffix removal", { questions: [spec({ options: [{ label: "A" }, { label: "A (Recommended)" }] })] }],
  ["item id over 64 bytes", { questions: [spec({ id: "x".repeat(65) })] }],
  ["duplicate item ids", { questions: [spec(), spec()] }],
];
for (const [name, overrides] of unanswerableCases) {
  test(`projection is unanswerable, with no items, when ${name}`, () => {
    const prompt = projectWatchQuestion(observation(overrides), { hostId: HOST, title: "部署任务" });
    assert.equal(prompt.answerable, false);
    assert.equal(Object.hasOwn(prompt, "items"), false);
    const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [], question: prompt });
    assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
  });
}

test("text that fits exactly stays answerable; whitespace folding is not information loss", () => {
  const prompt = projectWatchQuestion(observation({ questions: [spec({
    question: `${"问".repeat(52)}\nab?`, options: [{ label: "选".repeat(21) }, { label: "B" }] })] }), { hostId: HOST, title: "t" });
  assert.equal(prompt.answerable, true);
  assert.equal(prompt.items?.[0]?.text, `${"问".repeat(52)} ab?`);
  assert.equal(Buffer.byteLength(prompt.items![0]!.text), 160);
});

test("long text is shown shortened with an ellipsis and stays answerable", () => {
  const prompt = projectWatchQuestion(observation({ questions: [spec({
    question: "问".repeat(200), header: "头".repeat(30), detail: "细".repeat(300),
    options: [{ label: "选".repeat(40) }, { label: "B" }] })] }), { hostId: HOST, title: "t" });
  assert.equal(prompt.answerable, true);
  const item = prompt.items![0]!;
  for (const [text, limit] of [[item.text, 480], [item.header!, 48], [item.detail!, 480], [item.options[0]!, 96]] as const) {
    assert.ok(Buffer.byteLength(text) <= limit, `${text.length} chars over ${limit}`);
    assert.ok(text.endsWith("…"));
  }
});

test("symbols the font lacks are respelled; a few rare glyphs become ? and stay answerable", () => {
  const prompt = projectWatchQuestion(observation({ questions: [spec({
    question: "部署到鑫环境→生产？（≥ 2 台）", options: [{ label: "🚀 Ship ✓" }, { label: "Ｂ" }] })] }), { hostId: HOST, title: "t" });
  assert.equal(prompt.answerable, true);
  assert.equal(prompt.items![0]!.text, "部署到?环境->生产？（>= 2 台）");
  assert.deepEqual(prompt.items![0]!.options, ["Ship v", "B"]);
});

test("Chinese recommended markers set the default like DSH does", () => {
  for (const suffix of [" (推荐)", "（推荐）", " (Recommended)"]) {
    const prompt = projectWatchQuestion(observation({ questions: [spec({ options: [{ label: `甲${suffix}` }, { label: "乙" }] })] }),
      { hostId: HOST, title: "t" });
    assert.deepEqual(prompt.items![0]!.options, ["甲", "乙"]);
    assert.deepEqual(prompt.items![0]!.defaults, [0]);
  }
});

test("title is sanitized to 160 bytes and never empty", () => {
  const long = projectWatchQuestion(observation(), { hostId: HOST, title: `${"题".repeat(80)}\r\n` });
  assert.ok(Buffer.byteLength(long.title) <= 160);
  assert.equal(projectWatchQuestion(observation(), { hostId: HOST, title: "" }).title, "DSH question");
});

test("snapshot validation accepts the question shape and rejects malformed ones", () => {
  const prompt = projectWatchQuestion(observation(), { hostId: HOST, title: "部署任务" });
  const base = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [] });
  assert.equal(Object.hasOwn(base, "question"), false, "absent when nothing is waiting");
  assert.doesNotThrow(() => parseWatchDataSnapshot({ ...base, question: null }));
  assert.doesNotThrow(() => parseWatchDataSnapshot({ ...base, question: prompt }));
  const item = prompt.items![0]!;
  const bad: unknown[] = [
    { ...prompt, provider: "codex" },
    { ...prompt, answerable: "yes" },
    { ...prompt, answerable: false },
    { ...prompt, items: [] },
    { ...prompt, items: [item, { ...item, id: "q2" }, { ...item, id: "q3" }, { ...item, id: "q4" }, { ...item, id: "q5" }] },
    { ...prompt, items: [item, item] },
    { ...prompt, items: [{ ...item, options: [] }] },
    { ...prompt, items: [{ ...item, options: ["a", "b", "c", "d", "e"] }] },
    { ...prompt, items: [{ ...item, options: ["x".repeat(97), "b"] }] },
    { ...prompt, items: [{ ...item, text: "x".repeat(481) }] },
    { ...prompt, items: [{ ...item, header: "x".repeat(49) }] },
    { ...prompt, items: [{ ...item, detail: "x".repeat(481) }] },
    { ...prompt, items: [{ ...item, detail: "" }] },
    { ...prompt, items: [{ ...item, defaults: [0.5] }] },
    { ...prompt, items: [{ ...item, defaults: [2] }] },
    { ...prompt, items: [{ ...item, defaults: [0, 1] }] },
    { ...prompt, items: [{ ...item, multi: true, defaults: [0, 0] }] },
    { ...prompt, requestId: "x".repeat(161) },
    { ...prompt, title: "a\nb" },
  ];
  for (const question of bad) {
    assert.throws(() => parseWatchDataSnapshot({ ...base, question }), /question/u, JSON.stringify(question).slice(0, 120));
  }
  const unanswerable = { requestId: "r", provider: "dsh", hostId: HOST, sessionId: SESSION, title: "t", answerable: false };
  assert.doesNotThrow(() => parseWatchDataSnapshot({ ...base, question: unanswerable }));
  assert.doesNotThrow(() => parseWatchDataSnapshot({ ...base, question: { ...prompt, items: [{ ...item, multi: true, defaults: [0, 1] }] } }));
});

test("a fully loaded question stays within the wire budget and uses integers only", () => {
  // Every field at its byte limit, 4 questions x 4 options, all multi-select
  // with every option recommended: the largest object the projection can emit.
  const maxQuestions = [0, 1, 2, 3].map((index) => spec({
    id: `${index}`.padEnd(64, "i"),
    question: "问".repeat(53),
    header: "头".repeat(10),
    multiSelect: true,
    options: [0, 1, 2, 3].map((option) => ({ label: `${"选".repeat(21)}${option} (Recommended)` })),
  }));
  const max = projectWatchQuestion(observation({ requestId: "r".repeat(128), questions: maxQuestions }),
    { hostId: "h".repeat(96), title: "题".repeat(53) });
  assert.equal(max.answerable, true);
  const maxBytes = Buffer.byteLength(canonicalizeBridgeJson(max));
  // Realistic full load: short ids, typical CJK question and option lengths.
  const typical = projectWatchQuestion(observation({ questions: [0, 1, 2, 3].map((index) => spec({
    id: `q${index}`, question: "这次改动需要同时更新哪些相关模块的测试用例？", header: "测试范围", multiSelect: index % 2 === 0,
    options: [{ label: "单元测试 (Recommended)" }, { label: "集成测试" }, { label: "端到端测试" }, { label: "全部跳过" }],
  })) }), { hostId: HOST, title: "重构认证模块并补齐测试" });
  assert.equal(typical.answerable, true);
  const typicalBytes = Buffer.byteLength(canonicalizeBridgeJson(typical));
  process.stdout.write(`question canonical bytes: typical=${typicalBytes} max=${maxBytes}\n`);
  assert.ok(typicalBytes <= 1_536, `typical ${typicalBytes}`);
  assert.ok(maxBytes <= 3_072, `max ${maxBytes}`);
  const walk = (value: unknown, depth: number): number => {
    if (typeof value === "number") assert.ok(Number.isInteger(value));
    if (Array.isArray(value)) return Math.max(depth, ...value.map((child) => walk(child, depth + 1)));
    if (value && typeof value === "object") {
      assert.ok(Object.keys(value).length <= 32);
      return Math.max(depth, ...Object.values(value).map((child) => walk(child, depth + 1)));
    }
    return depth;
  };
  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [], question: max });
  assert.ok(walk(snapshot, 1) <= 12);
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
});

// ---------------------------------------------------------------- command validation

test("question.answer validates shape, integer ranges and non-empty choices", () => {
  const ok = answerCommand(null, [[0], [1, 3]], { requestId: "question:1" });
  assert.equal(isWatchCommand(ok), true);
  assert.equal(isMutatingWatchCommand(ok), true);
  for (const answers of [[], [[]], [[4]], [[-1]], [[0.5]], [["0"]], [[0, 0]], [[0, 1, 2, 3, 0]], [[0], [0], [0], [0], [0]], "0", [0]]) {
    assert.equal(isWatchCommand({ ...ok, answers }), false, JSON.stringify(answers));
  }
  assert.equal(isWatchCommand({ ...ok, target: { ...ok.target, provider: "codex" } }), false);
  assert.equal(isWatchCommand({ ...ok, requestId: "" }), false);
  assert.equal(isWatchCommand({ ...ok, requestId: undefined }), false);
});

// ---------------------------------------------------------------- adapter: polling and hysteresis

test("adapter polls only DSH sessions waiting on a question", async () => {
  const transport = new FakeTransport();
  const adapter = new DshQuestionAdapter(HOST, transport, { log: () => undefined });
  adapter.syncTasks([
    task(SESSION),
    task(OTHER, { attentionKind: "approval" }),
    task("bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", { hostId: "other-host" }),
    task("cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee", { status: "running", attentionKind: undefined }),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(transport.observed, [SESSION]);
  assert.match(adapter.current()!.requestId, /^question:eeee#[0-9a-f]{8}$/u);
  adapter.close();
});

test("a single absence or failure does not withdraw a shown question; two absences do", async () => {
  const { transport, adapter } = await fixture();
  assert.ok(adapter.current());
  transport.observeError = new Error("renderer busy");
  await adapter.observeSession(SESSION);
  assert.ok(adapter.current(), "a failed read keeps the question");
  transport.observeError = null;
  transport.current.set(SESSION, null);
  await adapter.observeSession(SESSION);
  assert.ok(adapter.current(), "one definitive absence keeps it");
  await adapter.observeSession(SESSION);
  assert.equal(adapter.current(), null, "two consecutive absences drop it");
  adapter.close();
});

test("a reappearance resets the absence count", async () => {
  const { transport, adapter } = await fixture();
  transport.current.set(SESSION, null);
  await adapter.observeSession(SESSION);
  transport.current.set(SESSION, observation());
  await adapter.observeSession(SESSION);
  transport.current.set(SESSION, null);
  await adapter.observeSession(SESSION);
  assert.ok(adapter.current());
  adapter.close();
});

test("listing absences withdraw a question only once they span 1.5 s", async () => {
  let now = Date.now();
  const { transport, adapter } = await fixture(new FakeTransport(), () => now);
  // Direct reads fail: a failed read is never an absence, so only listings count.
  transport.observeError = new Error("renderer busy");
  adapter.syncTasks([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(adapter.current());
  now += 400;
  adapter.syncTasks([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(adapter.current(), "two listings 400 ms apart can share one stale Desktop state");
  now += 1_100;
  adapter.syncTasks([]);
  assert.equal(adapter.current(), null, "absent for 1.5 s");
  adapter.close();
});

test("a failed direct read after a listing absence is not the second absence", async () => {
  const transport = new FakeTransport();
  const adapter = new DshQuestionAdapter(HOST, transport, { log: () => undefined });
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  transport.observeError = new Error("renderer busy");
  adapter.syncTasks([]);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(adapter.current(), "a read failure keeps the question");
  adapter.close();
});

test("an HTTP body without a question list is a failed read, not an empty one", async () => {
  await withCompanion(() => ({ body: { protocolVersion: "2", sessionId: SESSION, status: "ok" } }), async (client) => {
    await assert.rejects(client.observe(SESSION), /mismatch/u);
  });
});

test("a session that stops waiting is confirmed by one direct read and withdrawn in the same round", async () => {
  const transport = new FakeTransport();
  let changes = 0;
  const adapter = new DshQuestionAdapter(HOST, transport, { log: () => undefined, onChange: () => { changes += 1; } });
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(adapter.current());
  assert.equal(changes, 1, "the question appearing is announced");
  transport.current.set(SESSION, null);
  transport.observed.length = 0;
  adapter.syncTasks([]);
  assert.ok(adapter.current(), "one listing alone is not enough");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(transport.observed, [SESSION], "the session was read directly");
  assert.equal(adapter.current(), null, "an empty direct read is the second absence");
  assert.equal(changes, 2, "the withdrawal is announced");
  adapter.close();
});

test("a listing that lags the Companion's question keeps it shown", async () => {
  const { transport, adapter } = await fixture();
  adapter.syncTasks([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(adapter.current(), "the direct read still found the question, which resets the absences");
  assert.ok(transport.observed.length >= 2);
  adapter.close();
});

test("an unconfirmed question is withdrawn after 30 seconds of failures", async () => {
  let now = Date.now();
  const { transport, adapter } = await fixture(new FakeTransport(), () => now);
  transport.observeError = new Error("down");
  now += 29_000;
  adapter.syncTasks([task()]);
  assert.ok(adapter.current());
  now += 1_000;
  adapter.syncTasks([task()]);
  assert.equal(adapter.current(), null);
  adapter.close();
});

test("failures back off per session and 404 pauses all polling silently", async () => {
  let now = 1_000_000;
  const transport = new FakeTransport();
  const logs: string[] = [];
  const adapter = new DshQuestionAdapter(HOST, transport, { now: () => now, log: (line) => logs.push(line) });
  transport.observeError = new Error("down");
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.observed.length, 1);
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.observed.length, 1, "inside the 1s backoff");
  now += 1_000;
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.observed.length, 2);
  now += 1_000;
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.observed.length, 2, "second failure doubles the backoff");

  transport.observeError = new DshQuestionUnsupportedError();
  now += 5_000;
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  const afterUnsupported = transport.observed.length;
  now += 59_000;
  adapter.syncTasks([task()]);
  await adapter.observeSession(SESSION);
  assert.equal(transport.observed.length, afterUnsupported, "no requests while the Companion lacks the endpoint");
  assert.equal(logs.filter((line) => /unavailable/u.test(line)).length, 1, "reported once");
  transport.observeError = null;
  now += 1_000;
  adapter.syncTasks([task()]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(transport.observed.length > afterUnsupported, "retries after the pause");
  assert.ok(adapter.current());
  adapter.close();
});

test("the newest waiting session is the one projected", async () => {
  const transport = new FakeTransport();
  transport.current.set(OTHER, observation({}, OTHER));
  const adapter = new DshQuestionAdapter(HOST, transport, { log: () => undefined });
  adapter.syncTasks([task(SESSION, { updatedAt: "2026-12-10T01:00:00.000Z" }),
    task(OTHER, { updatedAt: "2026-12-10T02:00:00.000Z", title: "Other" })]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.current()?.sessionId, OTHER);
  assert.equal(adapter.current()?.title, "Other");
  adapter.close();
});

// ---------------------------------------------------------------- adapter: answering

test("answer maps indexes back to the original labels and withdraws the question", async () => {
  const transport = new FakeTransport();
  transport.current.set(SESSION, observation({ questions: [spec(), spec({ id: "q2", question: "Checks", multiSelect: true,
    options: [{ label: "Lint" }, { label: "Unit (Recommended)" }, { label: "E2E" }] })] }));
  const { adapter } = await fixture(transport);
  const prompt = adapter.current();
  const result = await adapter.answerQuestion(answerCommand(prompt, [[0], [1, 2]]));
  assert.deepEqual(result, { status: "accepted" });
  assert.equal(transport.responded.length, 1);
  assert.equal(transport.responded[0]!.commandId, "command-17-9");
  assert.deepEqual(transport.responded[0]!.answers, [
    { id: "q1", selected: ["Staging (Recommended)"] }, { id: "q2", selected: ["Unit (Recommended)", "E2E"] }]);
  assert.equal(adapter.current(), null);
  // A lagging read of the same observation does not bring it back.
  transport.current.set(SESSION, transport.responded[0]!.observation);
  await adapter.observeSession(SESSION);
  assert.equal(adapter.current(), null);
  adapter.close();
});

test("answers that do not fit the shown question are invalid and never sent", async () => {
  const { transport, adapter } = await fixture();
  const prompt = adapter.current();
  for (const answers of [[[0, 1]], [[2]], [[0], [0]], [[]]]) {
    assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, answers)), { status: "rejected", reason: "invalid_command" });
  }
  assert.equal(transport.responded.length, 0);
  adapter.close();
});

test("unanswerable questions cannot be answered", async () => {
  const transport = new FakeTransport();
  transport.current.set(SESSION, observation({ answerable: false }));
  const { adapter } = await fixture(transport);
  assert.equal(adapter.current()?.answerable, false);
  assert.deepEqual(await adapter.answerQuestion(answerCommand(adapter.current(), [[0]])),
    { status: "rejected", reason: "invalid_command" });
  assert.equal(transport.responded.length, 0);
  adapter.close();
});

test("a wrong request or session is stale", async () => {
  const { transport, adapter } = await fixture();
  const prompt = adapter.current();
  assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, [[0]], { requestId: "question:other" })),
    { status: "rejected", reason: "stale" });
  assert.deepEqual(await adapter.answerQuestion(answerCommand({ ...prompt!, sessionId: OTHER }, [[0]])),
    { status: "rejected", reason: "stale" });
  assert.equal(transport.responded.length, 0);
  adapter.close();
});

test("an expired observation is re-observed; a changed context is stale and nothing is sent", async () => {
  let now = Date.now();
  const { transport, adapter } = await fixture(new FakeTransport(), () => now);
  const prompt = adapter.current();
  now += 29_000;
  transport.current.set(SESSION, observation({ context: "{\"changed\":true}", generation: 2 }));
  assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, [[0]])), { status: "rejected", reason: "stale" });
  assert.equal(transport.responded.length, 0);
  assert.equal(transport.observed.length, 2);
  adapter.close();
});

test("an expired observation with unchanged context is refreshed and answered with the fresh identity", async () => {
  let now = Date.now();
  const { transport, adapter } = await fixture(new FakeTransport(), () => now);
  const prompt = adapter.current();
  now += 29_000;
  transport.current.set(SESSION, observation({ observationId: "obs-2", generation: 2 }));
  assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, [[1]])), { status: "accepted" });
  assert.equal(transport.responded[0]!.observation.observationId, "obs-2");
  assert.deepEqual(transport.responded[0]!.answers, [{ id: "q1", selected: ["Production"] }]);
  adapter.close();
});

test("re-observation that withdrew the question is stale", async () => {
  let now = Date.now();
  const { transport, adapter } = await fixture(new FakeTransport(), () => now);
  const prompt = adapter.current();
  now += 29_000;
  transport.current.set(SESSION, null);
  assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, [[0]])), { status: "rejected", reason: "stale" });
  adapter.close();
});

test("Companion rejection is stale, 404 is unsupported, other failures keep the question for a re-observed retry", async () => {
  for (const [error, reason] of [[new DshQuestionRejectedError("stale_observation"), "stale"],
    [new DshQuestionUnsupportedError(), "unsupported"], [new Error("socket hang up"), "provider_unavailable"]] as const) {
    const { transport, adapter } = await fixture();
    const prompt = adapter.current();
    transport.respondError = error;
    assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, [[0]])), { status: "rejected", reason });
    assert.ok(adapter.current(), "still shown");
    transport.respondError = null;
    const observedBefore = transport.observed.length;
    if (reason !== "unsupported") {
      assert.deepEqual(await adapter.answerQuestion(answerCommand(prompt, [[0]])), { status: "accepted" });
      assert.equal(transport.observed.length, observedBefore + 1, "retry re-observes first");
    }
    adapter.close();
  }
});

// ---------------------------------------------------------------- router

function router(answerer?: DshQuestionAdapter) {
  return new RuntimeCommandRouter({ localHostId: HOST, controllerWatchSessionId: "watch-1", controllerLeaseEpoch: 17,
    getSessions: () => [], ...(answerer ? { questionAnswerer: answerer } : {}) });
}
const context = { watchSessionId: "watch-1", transportLeaseEpoch: 1 };

test("router enforces controller and lease, then delegates question.answer to the adapter", async () => {
  const { transport, adapter } = await fixture();
  const command = answerCommand(adapter.current(), [[0]]);
  assert.deepEqual(await router(adapter).handle(command, { ...context, watchSessionId: "other" }), { status: "rejected", reason: "stale_lease" });
  assert.deepEqual(await router(adapter).handle({ ...command, target: { ...command.target, leaseEpoch: 3 } }, context),
    { status: "rejected", reason: "stale_lease" });
  assert.deepEqual(await router(adapter).handle({ ...command, target: { ...command.target, hostId: "elsewhere" } }, context),
    { status: "rejected", reason: "provider_unavailable" });
  assert.equal(transport.responded.length, 0);
  const result = await router(adapter).handle(command, context);
  assert.deepEqual(result, { status: "accepted" });
  // Refreshed in place (row out of attention, DSH re-read), not by discarding the cache.
  assert.equal(refreshesSnapshotLocally(command, result), true, "an accepted answer refreshes the snapshot");
  assert.equal(shouldInvalidateSnapshot(command, result), false);
  adapter.close();
});

test("router without a question adapter answers unsupported", async () => {
  assert.deepEqual(await router().handle(answerCommand(null, [[0]], { requestId: "r" }), context),
    { status: "rejected", reason: "unsupported" });
});

// ---------------------------------------------------------------- HTTP client against a mock Companion

// The mock answers only requests that passed the challenge-response check and
// signs its answers; `unrouted` paths get the unsigned 404 of an older Companion.
async function withCompanion(handle: (request: FakeCompanionRequest, body: Record<string, unknown> | null) => { status?: number; body?: unknown },
  run: (client: DshQuestionClient) => Promise<void>, unrouted?: readonly string[]): Promise<void> {
  await withCompanionServer({ ...(unrouted ? { unrouted } : {}), handle: (request) => {
    const body = request.body.length ? JSON.parse(request.body.toString("utf8")) as Record<string, unknown> : null;
    const result = handle(request, body);
    return { status: result.status ?? 200, body: result.body === undefined ? "" : result.body };
  } }, async (port) => run(new DshQuestionClient({ port, token: TOKEN })));
}

test("HTTP client observes, posts the identity fields with label answers, and checks the receipt", async () => {
  const ticket = observation();
  const requests: { url: string | undefined; body: Record<string, unknown> | null }[] = [];
  await withCompanion((request, body) => {
    requests.push({ url: request.url, body });
    if (request.method === "GET") return { body: { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [ticket] } };
    return { body: { protocolVersion: "2", sessionId: SESSION, status: "ok", commandId: body!.commandId } };
  }, async (client) => {
    const observed = await client.observe(SESSION);
    assert.deepEqual(observed, ticket);
    await client.respond(observed!, "command-17-9", [{ id: "q1", selected: ["Staging (Recommended)"] }]);
  });
  assert.equal(requests[0]!.url, `/v1/questions?sessionId=${SESSION}`);
  assert.equal(requests[1]!.url, "/v1/questions/respond");
  assert.deepEqual(requests[1]!.body, {
    observationId: ticket.observationId, requestId: ticket.requestId, sessionId: SESSION, rendererId: ticket.rendererId,
    generation: ticket.generation, expiresAt: ticket.expiresAt, context: ticket.context, protocolVersion: "2",
    commandId: "command-17-9", answers: [{ id: "q1", selected: ["Staging (Recommended)"] }],
  });
});

test("HTTP client maps an old Companion 404 to unsupported and a rejected status to a rejection", async () => {
  await withCompanion(() => { throw new Error("an older Companion has no question route"); }, async (client) => {
    await assert.rejects(client.observe(SESSION), DshQuestionUnsupportedError);
    await assert.rejects(client.respond(observation(), "command-1", [{ id: "q1", selected: ["A"] }]), DshQuestionUnsupportedError);
  }, ["/v1/questions"]);
  await withCompanion(() => ({ status: 409, body: { protocolVersion: "2", sessionId: SESSION, status: "rejected",
    error: { code: "stale_observation", message: "gone" } } }), async (client) => {
    await assert.rejects(client.respond(observation(), "command-1", [{ id: "q1", selected: ["A"] }]),
      (error: unknown) => error instanceof DshQuestionRejectedError && error.code === "stale_observation");
  });
  await withCompanion(() => ({ body: { protocolVersion: "2", sessionId: SESSION, status: "unavailable" } }), async (client) => {
    await assert.rejects(client.observe(SESSION), /unavailable/u);
  });
});

test("HTTP client accepts an empty list and rejects mismatched or malformed observations", async () => {
  await withCompanion(() => ({ body: { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [] } }), async (client) => {
    assert.equal(await client.observe(SESSION), null);
  });
  const bad = [
    { protocolVersion: "2", sessionId: OTHER, status: "ok", questions: [observation()] },
    { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [observation(), observation()] },
    { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [observation({ expiresAt: new Date(Date.now() + 120_000).toISOString() })] },
    { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [observation({ expiresAt: new Date(Date.now() - 1).toISOString() })] },
    { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [observation({ kind: "poll" as never })] },
    { protocolVersion: "2", sessionId: SESSION, status: "ok", questions: [observation({ requestId: "bad id" })] },
    { protocolVersion: "1", sessionId: SESSION, status: "ok", questions: [] },
  ];
  for (const body of bad) {
    await withCompanion(() => ({ body }), async (client) => { await assert.rejects(client.observe(SESSION)); });
  }
  // A malformed question list is shown as "answer on the computer", not hidden.
  await withCompanion(() => ({ body: { protocolVersion: "2", sessionId: SESSION, status: "ok",
    questions: [{ ...observation(), questions: [{ id: "q1", question: 3 }] }] } }), async (client) => {
    const observed = await client.observe(SESSION);
    assert.equal(observed?.answerable, false);
    assert.deepEqual(observed?.questions, []);
  });
});

// ---------------------------------------------------------------- live snapshot integration

test("live snapshot carries the current question and updates it without rediscovery", async () => {
  let question: WatchQuestionPrompt | null = null;
  let discoveries = 0;
  const source = new LiveWatchSnapshotSource({ hostId: HOST, cacheTtlMs: 60_000,
    discoverSessions: async () => { discoveries++; return { sampledAt: new Date().toISOString(), providers: [], sessions: [], tasks: [] }; },
    discoverQuota: async () => { throw new Error("offline"); }, discoverClaudeQuota: async () => { throw new Error("offline"); },
    discoverPet: async () => null, getQuestion: () => question });
  const first = await source.load();
  assert.equal(Object.hasOwn(first, "question"), false);
  question = projectWatchQuestion(observation(), { hostId: HOST, title: "部署任务" });
  const second = await source.load();
  assert.deepEqual(second.question, question);
  assert.doesNotThrow(() => parseWatchDataSnapshot(second));
  assert.equal(await source.load(), second, "unchanged question keeps the cached object");
  question = null;
  assert.equal(Object.hasOwn(await source.load(), "question"), false);
  assert.equal(discoveries, 1);
});

// ---------------------------------------------------------------- review fixes

test("a detail (e.g. a plan-review's plan) is shown under the question; option descriptions are not sent", () => {
  const plan = projectWatchQuestion(observation({ kind: "plan-review", questions: [spec({ detail: "## Plan\n1. Refactor auth" })] }),
    { hostId: HOST, title: "t" });
  assert.equal(plan.answerable, true);
  assert.equal(plan.items![0]!.detail, "## Plan 1. Refactor auth");
  for (const detail of [undefined, "", "   "]) {
    const prompt = projectWatchQuestion(observation({ questions: [spec({ detail })] }), { hostId: HOST, title: "t" });
    assert.equal(prompt.answerable, true);
    assert.equal(Object.hasOwn(prompt.items![0]!, "detail"), false);
  }
  const described = projectWatchQuestion(observation({ questions: [spec({ options: [
    { label: "A", description: "鑫".repeat(300) }, { label: "B", description: "🚀" }] })] }), { hostId: HOST, title: "t" });
  assert.equal(described.answerable, true);
  assert.doesNotMatch(JSON.stringify(described), /鑫|🚀/u, "descriptions are never sent");
});

test("wire requestId is <companion id>#<content hash> and changes with the projected content only", () => {
  const base = projectWatchQuestion(observation(), { hostId: HOST, title: "t" });
  assert.match(base.requestId, /^question:eeee#[0-9a-f]{8}$/u);
  assert.equal(projectWatchQuestion(observation({ observationId: "obs-9", generation: 4 }), { hostId: HOST, title: "other" }).requestId,
    base.requestId, "identity churn without content change keeps the id");
  for (const changed of [spec({ question: "选择发布环境？" }), spec({ multiSelect: true }),
    spec({ options: [{ label: "Staging" }, { label: "Production" }] }), spec({ options: [{ label: "Staging (Recommended)" }, { label: "Prod" }] })]) {
    assert.notEqual(projectWatchQuestion(observation({ questions: [changed] }), { hostId: HOST, title: "t" }).requestId, base.requestId);
  }
});

test("a Companion requestId too long for the device is observed, projected unanswerable with a bounded wire id", async () => {
  const longId = `question:${"k".repeat(200)}`;
  const transport = new FakeTransport();
  transport.current.set(SESSION, observation({ requestId: longId }));
  const { adapter } = await fixture(transport);
  const prompt = adapter.current()!;
  assert.equal(prompt.answerable, false);
  assert.ok(Buffer.byteLength(prompt.requestId) <= 160);
  assert.match(prompt.requestId, /^dsh-question:[0-9a-f]{32}#[0-9a-f]{8}$/u);
  const snapshot = projectWatchDataSnapshot({ generatedAt: new Date().toISOString(), sessions: [], tasks: [], question: prompt });
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
  // 151 + "#" + 8 = 160 still fits.
  const fits = projectWatchQuestion(observation({ requestId: `q${"k".repeat(150)}` }), { hostId: HOST, title: "t" });
  assert.equal(fits.answerable, true);
  assert.equal(Buffer.byteLength(fits.requestId), 160);
  adapter.close();
  // The HTTP parser accepts it too rather than failing and backing off.
  await withCompanion(() => ({ body: { protocolVersion: "2", sessionId: SESSION, status: "ok",
    questions: [observation({ requestId: longId })] } }), async (client) => {
    assert.equal((await client.observe(SESSION))?.requestId, longId);
  });
});

test("content that changed under the same Companion requestId rejects the old answer as stale", async () => {
  const { transport, adapter } = await fixture();
  const shown = adapter.current();
  transport.current.set(SESSION, observation({ questions: [spec({ options: [{ label: "Production" }, { label: "Staging (Recommended)" }] })] }));
  await adapter.observeSession(SESSION);
  assert.notEqual(adapter.current()!.requestId, shown!.requestId);
  assert.deepEqual(await adapter.answerQuestion(answerCommand(shown, [[0]])), { status: "rejected", reason: "stale" });
  assert.equal(transport.responded.length, 0);
  assert.deepEqual(await adapter.answerQuestion(answerCommand(adapter.current(), [[0]])), { status: "accepted" });
  assert.deepEqual(transport.responded[0]!.answers, [{ id: "q1", selected: ["Production"] }]);
  adapter.close();
});

class SlowTransport extends FakeTransport {
  readonly delayMs: number;
  constructor(delayMs: number) { super(); this.delayMs = delayMs; }
  override async observe(sessionId: string) {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return await super.observe(sessionId);
  }
}

test("settleNewQuestions waits for a newly waiting session's first read, bounded by the deadline", async () => {
  const fast = new DshQuestionAdapter(HOST, new SlowTransport(40), { log: () => undefined });
  fast.syncTasks([task()]);
  await fast.settleNewQuestions(300);
  assert.ok(fast.current(), "fast Companion: question ready before publish");
  fast.close();

  const slow = new DshQuestionAdapter(HOST, new SlowTransport(1_000), { log: () => undefined });
  slow.syncTasks([task()]);
  const startedAt = performance.now();
  await slow.settleNewQuestions(300);
  const waited = performance.now() - startedAt;
  assert.ok(waited >= 250 && waited < 700, `waited ${waited}`);
  assert.equal(slow.current(), null, "slow Companion: publish goes ahead without it");
  slow.close();
});

test("settleNewQuestions does not wait for sessions already waiting or already shown", async () => {
  const transport = new SlowTransport(200);
  const adapter = new DshQuestionAdapter(HOST, transport, { log: () => undefined });
  adapter.syncTasks([task()]);
  await adapter.settleNewQuestions(1_000);
  assert.ok(adapter.current());
  adapter.syncTasks([task()]);
  const startedAt = performance.now();
  await adapter.settleNewQuestions(1_000);
  assert.ok(performance.now() - startedAt < 50, "second sync of the same session publishes immediately");
  adapter.close();
});

test("first DSH snapshot carries the attention row and its question in the same package", async () => {
  const adapter = new DshQuestionAdapter(HOST, new SlowTransport(30), { log: () => undefined });
  const dshTask = task();
  const source = new LiveWatchSnapshotSource({ hostId: HOST, cacheTtlMs: 60_000,
    discoverSessions: async () => ({ sampledAt: new Date().toISOString(), providers: [], sessions: [], tasks: [] }),
    discoverDshSessions: async () => {
      const discovered = { sampledAt: new Date().toISOString(),
        providers: [{ provider: "dsh" as const, available: true, sessions: [], tasks: [dshTask], skippedCount: 0 }],
        sessions: [], tasks: [dshTask] };
      adapter.syncTasks(discovered.tasks);
      await adapter.settleNewQuestions(300);
      return discovered;
    },
    discoverQuota: async () => { throw new Error("offline"); }, discoverClaudeQuota: async () => { throw new Error("offline"); },
    discoverPet: async () => null, getQuestion: () => adapter.current() });
  const snapshot = await source.load();
  assert.equal(snapshot.tasks[0]?.attentionKind, "question");
  assert.equal(snapshot.question?.sessionId, SESSION);
  assert.equal(snapshot.question?.answerable, true);
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
  adapter.close();
});
