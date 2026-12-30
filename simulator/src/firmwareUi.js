// Firmware presentation rules the simulator mirrors. Every constant and rule
// here is copied from firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/
// (app_vibe_coding.cpp, watch_status_tone.h, watch_notification_inbox.h,
// watch_attention_policy.h, watch_question_wizard.h); the firmware is the source
// of truth, so change it there first and copy the change here.

export const FW = {
  black: "#000000",
  white: "#FFFFFF",
  muted: "#9295A3",
  panel: "#111522",
  panelEdge: "#596080",
  panelPicked: "#2A3358",
  leftKey: "#FFD51F",
  rightKey: "#34DF7B",
  consumed: "#C7C9CE",
  panelRaised: "#161B2C",
  checkEdge: "#3D4463",
  commandText: "#C9CCDB",
  seenText: "#B9BCC8",
  historyEdge: "#1D2234",
  neutralFill: "#1B2033",
  neutralEdge: "#3A4160",
  stopFill: "#3A1A1F",
  stopText: "#FF9A9A",
  detailFill: "#0A0D17",
  detailEdge: "#2A3150",
  detailText: "#E9ECFF",
};

export const PROVIDER_COLOR = { codex: "#10A37F", claude: "#FF931E", dsh: "#4D6BFE" };
export const PROVIDER_TAB_FILL = { codex: "#FFFFFF", claude: "#FF931E", dsh: "#4D6BFE" };
export const PROVIDER_TAB_TEXT = { codex: "#000000", claude: "#000000", dsh: "#FFFFFF" };
export const PROVIDER_TINT = { codex: "#0B2A22", claude: "#3A2408", dsh: "#18204A" };
export const PROVIDER_TITLE = { codex: "Codex", claude: "Claude", dsh: "DSH" };
export const PROVIDER_UPPER = { codex: "CODEX", claude: "CLAUDE", dsh: "DSH" };
/** ProviderId enum order in the firmware: the provider tabs and their hit zones. */
export const PROVIDER_IDS = ["codex", "claude", "dsh"];

// watch_status_tone.h
export const STATUS = {
  red: "#FF5353",
  orange: "#FF9F1C",
  green: "#25DF72",
  blue: "#4D9BFF",
  sourceGrey: "#9295A3",
};

export function statusColor(tone) {
  return tone === "error" ? STATUS.red
    : tone === "action" ? STATUS.orange
      : tone === "completed" ? STATUS.green
        : STATUS.blue;
}

/** Task row attentionKind -> alert kind (watch_attention_policy.h; `reply` reads as input). */
export function alertKindForTask(attentionKind) {
  switch (attentionKind) {
    case "approval": return "approval";
    case "question": return "question";
    case "input":
    case "reply": return "input";
    case "completed": return "completed";
    case "error": return "error";
    default: return "generic";
  }
}

export function alertTakesScreen(kind) {
  return kind === "approval" || kind === "question";
}

export function toneForAlert(kind) {
  if (kind === "error") return "error";
  if (kind === "completed") return "completed";
  return "action";
}

export function toneForTask(task) {
  if (task.status === "attention") return toneForAlert(alertKindForTask(task.attentionKind));
  if (task.status === "done") return "completed";
  return "info";
}

export function toneForHistory(action) {
  return action === "approved" || action === "approved_all" ? "completed" : "info";
}

export function alertStatusText(kind) {
  switch (kind) {
    case "approval": return "APPROVAL";
    case "question": return "QUESTION";
    case "input": return "INPUT";
    case "completed": return "COMPLETED";
    case "error": return "ERROR";
    default: return "NEEDS YOU";
  }
}

export function notificationActionText(action) {
  switch (action) {
    case "approved": return "APPROVED";
    case "approved_all": return "APPROVED ALL";
    case "interrupted": return "INTERRUPTED";
    default: return "REJECTED";
  }
}

export function sessionKey(provider, sessionId) {
  return `${provider}:${sessionId}`;
}

function ageSeconds(nowIso, updatedAt) {
  const now = Date.parse(nowIso ?? "");
  const then = Date.parse(updatedAt ?? "");
  if (!Number.isFinite(now) || !Number.isFinite(then)) return -1;
  return Math.max(0, Math.round((now - then) / 1000));
}

/**
 * collectPending(): one entry per waiting session - the approval, the question,
 * then `attention` task rows in snapshot order. A prompt takes the title and age
 * of its session's task row when there is one.
 */
export function collectPending(state) {
  const items = [];
  const find = (key) => items.find((item) => item.key === key);
  const add = (provider, hostId, sessionId, kind, title, requestId) => {
    if (!sessionId) return null;
    const key = sessionKey(provider, sessionId);
    const existing = find(key);
    if (existing) return existing;
    const item = { key, kind, provider, hostId, sessionId, title, taskId: "", requestId: requestId ?? "", ageS: -1 };
    items.push(item);
    return item;
  };
  if (state.approval) {
    const a = state.approval;
    add(a.provider, a.hostId, a.sessionId, "approval", a.title, a.requestId);
  }
  if (state.question) {
    const q = state.question;
    add(q.provider, q.hostId, q.sessionId, "question", q.title, q.requestId);
  }
  for (const task of state.tasks ?? []) {
    const existing = find(sessionKey(task.provider, task.sessionId));
    if (existing) {
      if (!existing.taskId) {
        existing.taskId = task.id;
        if (task.title) existing.title = task.title;
        existing.ageS = ageSeconds(state.nowIso, task.updatedAt);
      }
      continue;
    }
    if (task.status !== "attention") continue;
    const item = add(task.provider, task.hostId, task.sessionId, alertKindForTask(task.attentionKind), task.title, null);
    if (item) {
      item.taskId = task.id;
      item.ageS = ageSeconds(state.nowIso, task.updatedAt);
    }
  }
  return items;
}

export function pendingUnread(item, readKeys) {
  return alertTakesScreen(item.kind) || !readKeys.includes(item.key);
}

export function unreadCount(items, readKeys) {
  return items.filter((item) => pendingUnread(item, readKeys)).length;
}

/** The Home capsule colour: red for an error, orange for a wait, green when only finished runs are unread. */
export function unreadTone(items, readKeys) {
  let action = false;
  let completed = false;
  for (const item of items) {
    if (!pendingUnread(item, readKeys)) continue;
    const tone = toneForAlert(item.kind);
    if (tone === "error") return "error";
    if (tone === "completed") completed = true;
    else action = true;
  }
  return action || !completed ? "action" : "completed";
}

/** Action section first, then unread finished runs; a finished run once read leaves the inbox. */
export function layoutInbox(items, readKeys) {
  const order = [];
  items.forEach((item, index) => { if (item.kind !== "completed") order.push(index); });
  const action = order.length;
  items.forEach((item, index) => {
    if (item.kind === "completed" && !readKeys.includes(item.key)) order.push(index);
  });
  return { order, action, completed: order.length - action, pending: order.length };
}

export function actionSectionTone(items, layout) {
  for (let i = 0; i < layout.action; i += 1) {
    if (items[layout.order[i]].kind === "error") return "error";
  }
  return "action";
}

export const INBOX_ROWS_PER_PAGE = 3;

export function inboxPageCount(pending, history) {
  const total = pending + history;
  return total === 0 ? 1 : Math.ceil(total / INBOX_ROWS_PER_PAGE);
}

/** The rows of one inbox page; a page out of range falls back to the first. */
export function inboxPage(page, layout, history) {
  const pages = inboxPageCount(layout.pending, history);
  const current = page >= pages ? 0 : page;
  const rows = [];
  const first = current * INBOX_ROWS_PER_PAGE;
  for (let at = first; at < layout.pending + history && rows.length < INBOX_ROWS_PER_PAGE; at += 1) {
    const pending = at < layout.pending;
    const section = at < layout.action ? "action" : pending ? "completed" : "earlier";
    rows.push({
      pending,
      section,
      index: pending ? layout.order[at] : at - layout.pending,
      heading: rows.length === 0 || section !== rows[rows.length - 1].section,
    });
  }
  return { page: current, pages, rows };
}

export function formatAge(seconds) {
  if (seconds < 0) return "";
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

// Task list: four rows a page, the right shoulder turns the page.
export const LIST_PAGE_ROWS = 4;

export function listPageCount(rows) {
  return rows === 0 ? 1 : Math.ceil(rows / LIST_PAGE_ROWS);
}

// watch_question_wizard.h: indices and bitmasks only.
export function beginWizard(question) {
  if (!question || !question.answerable || !question.items?.length) return null;
  return {
    requestId: question.requestId,
    index: 0,
    masks: question.items.map((item) => item.defaults.reduce((mask, option) => mask | (1 << option), 0)),
  };
}

export function wizardSelected(wizard, option) {
  return Boolean(wizard) && (wizard.masks[wizard.index] & (1 << option)) !== 0;
}

export function wizardToggle(wizard, question, option) {
  const item = question?.items?.[wizard?.index ?? -1];
  if (!wizard || !item || option >= item.options.length) return wizard;
  const bit = 1 << option;
  const masks = [...wizard.masks];
  masks[wizard.index] = item.multi ? masks[wizard.index] ^ bit : masks[wizard.index] === bit ? 0 : bit;
  return { ...wizard, masks };
}

/** Returns [wizard, step]; step is "moved" | "submit" | "need_selection" | "none". */
export function wizardNext(wizard, question) {
  if (!wizard) return [wizard, "none"];
  if (wizard.masks[wizard.index] === 0) return [wizard, "need_selection"];
  if (wizard.index + 1 < question.items.length) return [{ ...wizard, index: wizard.index + 1 }, "moved"];
  return [wizard, "submit"];
}

/** Returns [wizard, step]; step is "moved" | "close" | "none". */
export function wizardBack(wizard) {
  if (!wizard) return [wizard, "none"];
  if (wizard.index > 0) return [{ ...wizard, index: wizard.index - 1 }, "moved"];
  return [wizard, "close"];
}
