import assert from "node:assert/strict";
import test from "node:test";

import {
  createDemoWatchUiState,
  tasksForProvider,
  WATCH_UI_TOKENS,
} from "../../shared/watch-ui/model.ts";
import { reduceWatchUi } from "../../shared/watch-ui/reducer.ts";

test("provider selection swaps focus without moving provider attention counts", () => {
  const initial = createDemoWatchUiState();
  const next = reduceWatchUi(initial, { type: "provider.select", provider: "claude" });

  assert.equal(next.currentProvider, "claude");
  assert.equal(next.providers.codex.attentionCount, 2);
  assert.equal(next.providers.claude.attentionCount, 3);
});

test("shoulder colors are fixed and distinct from provider colors", () => {
  assert.equal(WATCH_UI_TOKENS.shoulder.left, "#ffd51f");
  assert.equal(WATCH_UI_TOKENS.shoulder.right, "#34df7b");
  assert.notEqual(WATCH_UI_TOKENS.shoulder.left, WATCH_UI_TOKENS.provider.codex);
  assert.notEqual(WATCH_UI_TOKENS.shoulder.right, WATCH_UI_TOKENS.provider.claude);
  assert.ok(WATCH_UI_TOKENS.shoulderStrokeWidth >= 10);
  assert.ok(WATCH_UI_TOKENS.fftStrokeWidth >= 3);
});

test("home shoulders open Task on the left and Voice on the right", () => {
  let state = createDemoWatchUiState();
  state = reduceWatchUi(state, { type: "shoulder.left" });
  assert.equal(state.screen, "tasks");
  state = reduceWatchUi(state, { type: "shoulder.left" });
  assert.equal(state.screen, "home");
  state = reduceWatchUi(state, { type: "shoulder.right" });
  assert.equal(state.screen, "recording");
});

test("voice and ASR shoulder actions follow the approved reversible flow", () => {
  let state = reduceWatchUi(createDemoWatchUiState(), { type: "shoulder.right" });
  state = reduceWatchUi(state, { type: "shoulder.right" });
  assert.equal(state.screen, "processing");
  state = reduceWatchUi(state, { type: "recording.processed", draft: "Run tests." });
  assert.equal(state.screen, "asr_review");
  assert.equal(state.asrDraft, "Run tests.");
  state = reduceWatchUi(state, { type: "shoulder.left" });
  assert.equal(state.lastAction, "draft_deleted");
});

test("A+B hold requests native StopWatch home from every screen", () => {
  const initial = reduceWatchUi(createDemoWatchUiState(), { type: "drawer.pull_down" });
  const next = reduceWatchUi(initial, { type: "shoulder.ab_hold" });
  assert.equal(next.screen, "notifications");
  assert.equal(next.exitToNativeHomeRequested, true);
});

test("pull-down opens approval notification history and reverse swipe closes it", () => {
  const opened = reduceWatchUi(createDemoWatchUiState(), { type: "drawer.pull_down" });
  assert.equal(opened.screen, "notifications");
  assert.equal(opened.notifications.length, 4);
  const closed = reduceWatchUi(opened, { type: "drawer.pull_up" });
  assert.equal(closed.screen, "home");
});

test("pull-up opens settings and reverse swipe closes it", () => {
  const opened = reduceWatchUi(createDemoWatchUiState(), { type: "drawer.pull_up" });
  assert.equal(opened.screen, "settings");
  const closed = reduceWatchUi(opened, { type: "drawer.pull_down" });
  assert.equal(closed.screen, "home");
});

test("approval all is capability gated in UI state", () => {
  const unavailable = reduceWatchUi(createDemoWatchUiState(), { type: "approval.approve_all" });
  assert.equal(unavailable.lastAction, "none");

  const enabled = {
    ...createDemoWatchUiState(),
    approval: { ...createDemoWatchUiState().approval!, allowApproveAll: true },
  };
  const approved = reduceWatchUi(enabled, { type: "approval.approve_all" });
  assert.equal(approved.lastAction, "approval_all");
});

test("home pet interaction is visible state and settles without changing provider", () => {
  const initial = createDemoWatchUiState();
  const reacted = reduceWatchUi(initial, { type: "pet.tap" });
  assert.equal(reacted.petReaction, "happy");
  assert.equal(reacted.petReactionCount, 1);
  assert.equal(reacted.lastAction, "pet_interacted");
  assert.equal(reacted.currentProvider, "codex");

  const settled = reduceWatchUi(reacted, { type: "pet.settle" });
  assert.equal(settled.petReaction, "idle");
  assert.equal(settled.petReactionCount, 1);
});

test("Task rows are scoped to the current provider and opening one requests desktop focus", () => {
  const initial = createDemoWatchUiState();
  assert.deepEqual(tasksForProvider(initial.tasks, "codex").map((task) => task.id), ["codex-auth", "codex-docs"]);

  const opened = reduceWatchUi(initial, { type: "task.open", taskId: "codex-auth" });
  assert.deepEqual(opened.desktopFocusRequest, {
    source: "task",
    sourceId: "codex-auth",
    hostId: "personal-mac",
    provider: "codex",
    sessionId: "codex-auth",
  });

  const crossProvider = reduceWatchUi(initial, { type: "task.open", taskId: "claude-api" });
  assert.equal(crossProvider.desktopFocusRequest, null);
});

test("Opening a notification switches provider and requests its exact desktop session", () => {
  const opened = reduceWatchUi(createDemoWatchUiState(), {
    type: "notification.open",
    notificationId: "notice-1",
  });
  assert.equal(opened.currentProvider, "claude");
  assert.equal(opened.selectedNotificationId, "notice-1");
  assert.equal(opened.desktopFocusRequest?.hostId, "work-pc");
  assert.equal(opened.desktopFocusRequest?.sessionId, "claude-api");
});
