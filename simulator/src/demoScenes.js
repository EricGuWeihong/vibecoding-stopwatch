// Neutral, made-up demo data for the simulator and the README screenshots.
// Nothing here may name a real session, project, person, company or path.
import { createDemoWatchUiState } from "../../shared/watch-ui/index.ts";
import { beginWizard } from "./firmwareUi.js";

const NOW = "2026-12-30T14:32:00+08:00";

function minutesAgo(minutes) {
  return new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
}

function task(id, provider, title, status, minutes, attentionKind) {
  return {
    id,
    hostId: "demo-pc",
    provider,
    sessionId: `session-${id}`,
    title,
    status,
    updatedAt: minutesAgo(minutes),
    ...(attentionKind ? { attentionKind } : {}),
  };
}

const TASKS = {
  approval: task("unit-tests", "dsh", "示例项目 · 单元测试", "attention", 2, "approval"),
  error: task("build-cache", "dsh", "构建缓存清理", "attention", 3, "error"),
  running: task("api-docs", "dsh", "接口文档整理", "running", 1),
  completed: task("login-style", "dsh", "登录页样式修复", "attention", 5, "completed"),
  done: task("export-script", "dsh", "数据导出脚本", "done", 40),
  release: task("release-check", "dsh", "demo-app 发布检查", "running", 8),
  codex: task("type-check", "codex", "demo-app 类型检查", "running", 4),
  claude: task("refactor-notes", "claude", "示例项目 · 重构建议", "done", 25),
};

const QUESTION = {
  requestId: "question-demo-1",
  provider: "dsh",
  hostId: "demo-pc",
  sessionId: TASKS.release.sessionId,
  title: TASKS.release.title,
  answerable: true,
  items: [
    {
      id: "environment",
      header: "环境",
      text: "先部署到哪个环境？",
      detail: "部署完成后会自动运行冒烟测试。",
      multi: false,
      options: ["Staging", "Production", "先不部署"],
      defaults: [0],
    },
    {
      id: "notify",
      header: "通知",
      text: "部署完成后通知谁？",
      multi: false,
      options: ["只通知我", "通知整个团队"],
      defaults: [],
    },
  ],
};

const APPROVAL = {
  requestId: "approval-demo-1",
  provider: "dsh",
  hostId: "demo-pc",
  sessionId: TASKS.approval.sessionId,
  turnId: "turn-demo-1",
  title: "执行命令 · 示例项目",
  detail: "pnpm test --filter demo-app",
  allowApproveAll: true,
};

const HISTORY = [
  { id: "notice-1", hostId: "demo-pc", provider: "dsh", sessionId: TASKS.running.sessionId, title: "接口文档整理", action: "approved", occurredAt: minutesAgo(30), timeText: "14:02" },
  { id: "notice-2", hostId: "demo-pc", provider: "codex", sessionId: TASKS.codex.sessionId, title: "demo-app 依赖升级", action: "rejected", occurredAt: minutesAgo(75), timeText: "13:17" },
  { id: "notice-3", hostId: "demo-pc", provider: "claude", sessionId: TASKS.claude.sessionId, title: "示例项目 · 重构建议", action: "approved_all", occurredAt: minutesAgo(140), timeText: "12:12" },
];

const VOICE_TEXT = "把登录页按钮改成品牌蓝，然后运行 pnpm test 确认没有回归。";

function providers(base) {
  const sampledAt = NOW;
  return {
    codex: {
      ...base.providers.codex,
      attentionCount: 0,
      activeCount: 1,
      leftQuota: { mode: "remaining", label: "WEEK", remainingRatio: 0.64, valueText: "64% LEFT", resetText: "RESETS FRI", sampledAt },
      rightQuota: { mode: "daily", label: "7 DAYS", levels: [1, 2, 0, 3, 2, 4, 1], valueText: "2.1M TOK", detailText: "TODAY 180K", sampledAt },
    },
    claude: {
      ...base.providers.claude,
      attentionCount: 0,
      activeCount: 0,
      leftQuota: { mode: "remaining", label: "5 HOURS", remainingRatio: 0.72, valueText: "72% LEFT", resetText: "RESETS 18:00", sampledAt },
      rightQuota: { mode: "remaining", label: "WEEK", remainingRatio: 0.55, valueText: "55% LEFT", resetText: "RESETS MON", sampledAt },
    },
    dsh: {
      ...base.providers.dsh,
      attentionCount: 2,
      activeCount: 2,
      leftQuota: { mode: "remaining", label: "30 DAYS", remainingRatio: 0.42, valueText: "$48.60 EST", tone: 1, sampledAt },
      rightQuota: { mode: "daily", label: "7 DAYS", levels: [1, 2, 0, 3, 2, 4, 1], valueText: "$21.30 EST", detailText: "TODAY $3.10", sampledAt },
    },
  };
}

/** The demo state every scene starts from: DSH selected, one approval and one finished run unread. */
export function createSimulatorDemoState() {
  const base = createDemoWatchUiState();
  return {
    ...base,
    screen: "home",
    returnScreen: "home",
    currentProvider: "dsh",
    providers: providers(base),
    timeText: "14:32",
    batteryPercent: 86,
    batteryCharging: false,
    recordingSeconds: 7,
    asrDraft: VOICE_TEXT,
    asrDraftSynced: true,
    tasks: [TASKS.approval, TASKS.running, TASKS.completed, TASKS.done, TASKS.release, TASKS.codex, TASKS.claude],
    notifications: HISTORY,
    approval: APPROVAL,
    // Simulator-only fields, mirroring firmware-local state.
    dataSource: "demo",
    nowIso: NOW,
    question: null,
    questionWizard: null,
    inboxRead: [],
    taskPage: 0,
    notificationPage: 0,
    approvalDetailsOpen: false,
    recordingPartial: VOICE_TEXT,
  };
}

export const SCENES = [
  { id: "home", label: "Home" },
  { id: "tasks", label: "Tasks" },
  { id: "notifications", label: "Inbox" },
  { id: "question", label: "Question" },
  { id: "approval", label: "Approval" },
  { id: "voice", label: "Voice" },
  { id: "voice-review", label: "Review" },
  { id: "settings", label: "Settings" },
];

const SCENE_SCREEN = {
  home: "home",
  tasks: "tasks",
  notifications: "notifications",
  question: "question",
  approval: "approval",
  voice: "recording",
  "voice-review": "asr_review",
  settings: "settings",
};

export function sceneScreen(scene) {
  return SCENE_SCREEN[scene] ?? "home";
}

/**
 * Demo data for one scene. The scenes share one dataset; the task list adds a
 * failed run so all four status colours show, and the question scene adds the
 * pending question.
 */
export function createSceneState(scene) {
  const state = createSimulatorDemoState();
  const screen = sceneScreen(scene);
  const returnScreen = screen === "tasks" || screen === "notifications" || screen === "settings" ? "home" : screen;
  if (scene === "tasks") {
    return {
      ...state,
      screen,
      returnScreen,
      tasks: [TASKS.approval, TASKS.error, TASKS.running, TASKS.completed, TASKS.done, TASKS.release, TASKS.codex, TASKS.claude],
    };
  }
  if (scene === "question") {
    return {
      ...state,
      screen,
      returnScreen,
      tasks: state.tasks.map((row) => row.id === TASKS.release.id ? { ...row, status: "attention", attentionKind: "question" } : row),
      question: QUESTION,
      questionWizard: beginWizard(QUESTION),
    };
  }
  if (scene === "voice") return { ...state, screen, returnScreen, recordingSeconds: 7 };
  return { ...state, screen, returnScreen };
}

export const DEMO_QUESTION = QUESTION;
