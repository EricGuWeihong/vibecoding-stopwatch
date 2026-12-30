import assert from "node:assert/strict";
import test from "node:test";

import { createSceneState } from "../src/demoScenes.js";
import {
  STATUS,
  beginWizard,
  collectPending,
  inboxPage,
  layoutInbox,
  statusColor,
  toneForTask,
  unreadCount,
  unreadTone,
  wizardNext,
  wizardToggle,
} from "../src/firmwareUi.js";
import { reduceSimulator } from "../src/simState.js";
import { approvalLayout, eventForTap, notificationLayout } from "../src/watchRenderer.js";

const row = (id, status, attentionKind, provider = "dsh") => ({
  id, hostId: "h", provider, sessionId: `s-${id}`, title: id, status, updatedAt: "2026-01-01T00:00:00Z",
  ...(attentionKind ? { attentionKind } : {}),
});

test("task dots use the firmware status colours", () => {
  assert.equal(statusColor(toneForTask(row("a", "running"))), STATUS.blue);
  assert.equal(statusColor(toneForTask(row("a", "done"))), STATUS.green);
  assert.equal(statusColor(toneForTask(row("a", "attention", "approval"))), STATUS.orange);
  assert.equal(statusColor(toneForTask(row("a", "attention"))), STATUS.orange);
  assert.equal(statusColor(toneForTask(row("a", "attention", "error"))), STATUS.red);
  assert.equal(statusColor(toneForTask(row("a", "attention", "completed"))), STATUS.green);
});

test("inbox lists the approval first, one entry per session, and the badge takes the most urgent tone", () => {
  const approval = { requestId: "r", provider: "dsh", hostId: "h", sessionId: "s-x", title: "Approve", detail: "", allowApproveAll: false, turnId: null };
  const state = {
    approval,
    question: null,
    nowIso: "2026-01-01T00:05:00Z",
    tasks: [row("x", "attention", "approval"), row("done", "attention", "completed"), row("bad", "attention", "error"), row("run", "running")],
  };
  const items = collectPending(state);
  assert.deepEqual(items.map((item) => item.kind), ["approval", "completed", "error"]);
  assert.equal(items[0].title, "x", "a prompt takes its task row's title");
  assert.equal(items[0].ageS, 300);
  assert.equal(unreadCount(items, []), 3);
  assert.equal(unreadTone(items, []), "error");
  assert.equal(unreadTone(items.filter((item) => item.kind === "completed"), []), "completed");

  const layout = layoutInbox(items, []);
  assert.deepEqual([layout.action, layout.completed], [2, 1]);
  const read = layoutInbox(items, [items[1].key]);
  assert.equal(read.completed, 0, "a finished run once seen leaves the inbox");
});

test("inbox pages hold three rows and start each section with its heading", () => {
  const layout = { order: [0, 1, 2], action: 2, completed: 1, pending: 3 };
  const first = inboxPage(0, layout, 2);
  assert.equal(first.pages, 2);
  assert.deepEqual(first.rows.map((r) => [r.section, r.heading]), [["action", true], ["action", false], ["completed", true]]);
  const second = inboxPage(1, layout, 2);
  assert.deepEqual(second.rows.map((r) => [r.section, r.heading, r.index]), [["earlier", true, 0], ["earlier", false, 1]]);
  assert.equal(inboxPage(5, layout, 2).page, 0, "a page out of range falls back to the first");
});

test("question wizard starts from the defaults and refuses to advance without a choice", () => {
  const question = {
    requestId: "q", answerable: true,
    items: [
      { options: ["A", "B"], defaults: [0], multi: false },
      { options: ["C", "D"], defaults: [], multi: true },
    ],
  };
  let wizard = beginWizard(question);
  assert.deepEqual(wizard.masks, [1, 0]);
  wizard = wizardToggle(wizard, question, 0);
  assert.equal(wizard.masks[0], 0, "tapping the chosen single option clears it");
  assert.equal(wizardNext(wizard, question)[1], "need_selection");
  wizard = wizardToggle(wizard, question, 1);
  [wizard] = wizardNext(wizard, question);
  assert.equal(wizard.index, 1);
  wizard = wizardToggle(wizardToggle(wizard, question, 0), question, 1);
  assert.equal(wizard.masks[1], 3, "multi choice toggles each option");
  assert.equal(wizardNext(wizard, question)[1], "submit");
});

test("question scene: NEXT walks the items, the last one submits and returns Home", () => {
  let state = createSceneState("question");
  assert.equal(state.screen, "question");
  state = reduceSimulator(state, { type: "shoulder.right" });
  assert.equal(state.questionWizard.index, 1);
  state = reduceSimulator(state, { type: "shoulder.right" });
  assert.equal(state.lastAction, "question_needs_selection");
  state = reduceSimulator(state, { type: "question.toggle", option: 0 });
  state = reduceSimulator(state, { type: "shoulder.right" });
  assert.equal(state.screen, "home");
  assert.equal(state.question, null);
  state = reduceSimulator(createSceneState("question"), { type: "shoulder.left" });
  assert.equal(state.screen, "home", "CLOSE on the first item leaves without answering");
  assert.notEqual(state.question, null);
});

test("task list: the right shoulder turns the page, a tap on an approval row opens it", () => {
  let state = createSceneState("tasks");
  state = reduceSimulator(state, { type: "shoulder.right" });
  assert.equal(state.taskPage, 1);
  state = reduceSimulator(state, { type: "shoulder.right" });
  assert.equal(state.taskPage, 0);
  const tap = eventForTap(state, 233, 128 + 20);
  assert.deepEqual(tap, { type: "task.open", taskId: "unit-tests" });
  assert.equal(reduceSimulator(state, tap).screen, "approval");
});

test("notification page shows ACTION, COMPLETED and EARLIER; tapping a finished run marks it seen", () => {
  const state = createSceneState("notifications");
  const { entries } = notificationLayout(state);
  assert.deepEqual(entries.map((entry) => entry.section), ["action", "completed", "earlier"]);
  const completed = entries[1].rect;
  const tap = eventForTap(state, completed.x + 40, completed.y + 20);
  assert.deepEqual(tap, { type: "inbox.open", row: 1 });
  const next = reduceSimulator(state, tap);
  assert.equal(notificationLayout(next).entries.some((entry) => entry.section === "completed"), false);
});

test("approval buttons and DETAILS hit where they are drawn", () => {
  const state = createSceneState("approval");
  const blocks = Object.fromEntries(approvalLayout(null, state).blocks.map((block) => [block.kind, block.rect]));
  const centre = (rect) => [rect.x + rect.w / 2, rect.y + rect.h / 2];
  assert.deepEqual(eventForTap(state, ...centre(blocks.allow)), { type: "approval.approve_all" });
  assert.deepEqual(eventForTap(state, ...centre(blocks.interrupt)), { type: "turn.interrupt" });
  assert.deepEqual(eventForTap(state, ...centre(blocks.details)), { type: "approval.toggle_details" });
  const decided = reduceSimulator(state, { type: "shoulder.right" });
  assert.equal(decided.screen, "home");
  assert.equal(decided.approval, null);
});

test("demo data stays neutral", () => {
  const text = JSON.stringify(["home", "tasks", "notifications", "question", "approval", "voice"].map(createSceneState));
  for (const host of text.match(/"hostId":"[^"]*"/g)) assert.equal(host, '"hostId":"demo-pc"');
  assert.doesNotMatch(text, /[A-Za-z]:\\\\|\/Users\/|\/home\//, "no file system paths");
});
