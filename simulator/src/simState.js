// The simulator's state machine: the shared Watch UI reducer plus the
// firmware-local behaviour the shared model does not carry (the question
// wizard, inbox read marks, list pages, the approval details toggle). Anything
// not handled here goes to reduceWatchUi unchanged.
import { reduceWatchUi } from "../../shared/watch-ui/index.ts";
import { createSceneState, sceneScreen } from "./demoScenes.js";
import {
  beginWizard,
  collectPending,
  inboxPage,
  layoutInbox,
  listPageCount,
  wizardBack,
  wizardNext,
  wizardToggle,
} from "./firmwareUi.js";

function home(state, extra = {}) {
  return { ...state, screen: "home", returnScreen: "home", ...extra };
}

function visibleTasks(state) {
  return state.tasks.filter((task) => task.provider === state.currentProvider);
}

/** The firmware clears a decided wait locally before the next snapshot confirms it. */
function settleSession(state, provider, sessionId) {
  return state.tasks.map((task) =>
    task.provider === provider && task.sessionId === sessionId && task.status === "attention"
      ? { ...task, status: "running", attentionKind: undefined }
      : task);
}

function decideApproval(state, event) {
  const approval = state.approval;
  const next = reduceWatchUi(state, event);
  if (!approval || next === state) return next;
  return {
    ...next,
    approval: null,
    approvalDetailsOpen: false,
    tasks: settleSession(state, approval.provider, approval.sessionId),
  };
}

function openQuestion(state) {
  if (!state.question) return state;
  return {
    ...state,
    screen: "question",
    returnScreen: "question",
    questionWizard: state.questionWizard?.requestId === state.question.requestId
      ? state.questionWizard
      : beginWizard(state.question),
  };
}

function openApproval(state) {
  if (!state.approval) return state;
  return { ...state, screen: "approval", returnScreen: "approval", approvalDetailsOpen: false };
}

function openTask(state, taskId) {
  const task = visibleTasks(state).find((candidate) => candidate.id === taskId);
  if (!task) return state;
  if (task.status === "attention") {
    if (task.attentionKind === "question" && state.question?.sessionId === task.sessionId) return openQuestion(state);
    if ((task.attentionKind === "approval" || !task.attentionKind) && state.approval?.sessionId === task.sessionId) {
      return openApproval(state);
    }
  }
  // Focus queued: the firmware goes straight back to Home so the wearer can dictate.
  return home(reduceWatchUi(state, { type: "task.open", taskId }));
}

function openInboxRow(state, rowIndex) {
  const items = collectPending(state);
  const layout = layoutInbox(items, state.inboxRead);
  const { rows } = inboxPage(state.notificationPage, layout, state.notifications.length);
  const row = rows[rowIndex];
  if (!row) return state;
  if (!row.pending) {
    return reduceWatchUi(state, { type: "notification.open", notificationId: state.notifications[row.index].id });
  }
  const item = items[row.index];
  // A finished run needs nothing: the tap only marks it seen.
  if (item.kind === "completed") return { ...state, inboxRead: [...state.inboxRead, item.key] };
  if (item.kind === "approval" && state.approval) return openApproval(state);
  if (item.kind === "question" && state.question) return openQuestion(state);
  return {
    ...state,
    inboxRead: state.inboxRead.includes(item.key) ? state.inboxRead : [...state.inboxRead, item.key],
    desktopFocusRequest: {
      source: "task",
      sourceId: item.taskId || item.sessionId,
      hostId: item.hostId,
      provider: item.provider,
      sessionId: item.sessionId,
    },
    lastAction: "desktop_focus_requested",
  };
}

function questionShoulder(state, side) {
  if (!state.question || !state.questionWizard) return home(state);
  if (side === "left") {
    const [wizard, step] = wizardBack(state.questionWizard);
    // Closing is not answering: the question stays pending.
    return step === "close" ? home(state) : { ...state, questionWizard: wizard };
  }
  const [wizard, step] = wizardNext(state.questionWizard, state.question);
  if (step === "need_selection") return { ...state, lastAction: "question_needs_selection" };
  if (step === "moved") return { ...state, questionWizard: wizard };
  const question = state.question;
  return home(state, {
    question: null,
    questionWizard: null,
    tasks: settleSession(state, question.provider, question.sessionId),
    lastAction: "question_answered",
  });
}

export function reduceSimulator(state, event) {
  switch (event.type) {
    case "scene.set": {
      if (state.dataSource !== "live") return createSceneState(event.scene);
      const screen = sceneScreen(event.scene);
      if (screen === "question") return openQuestion(state);
      if (screen === "approval") return openApproval(state);
      return { ...state, screen, returnScreen: screen === "tasks" || screen === "notifications" || screen === "settings" ? "home" : screen };
    }
    case "snapshot.apply": {
      const next = reduceWatchUi(state, event);
      const question = event.snapshot.question ?? null;
      return {
        ...next,
        dataSource: "live",
        nowIso: event.snapshot.generatedAt,
        question,
        questionWizard: question && state.questionWizard?.requestId === question.requestId
          ? state.questionWizard
          : beginWizard(question),
      };
    }
    case "question.open":
      return openQuestion(state);
    case "question.toggle":
      if (state.screen !== "question") return state;
      return { ...state, questionWizard: wizardToggle(state.questionWizard, state.question, event.option) };
    case "approval.toggle_details":
      return state.screen === "approval" ? { ...state, approvalDetailsOpen: !state.approvalDetailsOpen } : state;
    case "approval.approve_all":
    case "turn.interrupt":
      return decideApproval(state, event);
    case "task.open":
      return openTask(state, event.taskId);
    case "inbox.open":
      return openInboxRow(state, event.row);
    case "provider.select":
    case "provider.swipe":
      return { ...reduceWatchUi(state, event), taskPage: 0 };
    case "drawer.pull_down":
      if (state.screen === "question" || state.screen === "approval") {
        return home(state, { approvalDetailsOpen: false });
      }
      if (state.screen === "home") return { ...reduceWatchUi(state, event), notificationPage: 0 };
      return reduceWatchUi(state, event);
    case "shoulder.left":
      switch (state.screen) {
        case "question": return questionShoulder(state, "left");
        case "approval": return decideApproval(state, event);
        case "tasks":
        case "notifications":
        case "settings": return home(state);
        case "home": return { ...reduceWatchUi(state, event), taskPage: 0 };
        default: return reduceWatchUi(state, event);
      }
    case "shoulder.right":
      switch (state.screen) {
        case "question": return questionShoulder(state, "right");
        case "approval": return decideApproval(state, event);
        case "tasks": {
          // Rows open with a tap; the shoulder only turns the page.
          const pages = listPageCount(visibleTasks(state).length);
          return pages > 1 ? { ...state, taskPage: (state.taskPage + 1) % pages } : state;
        }
        case "notifications": {
          const layout = layoutInbox(collectPending(state), state.inboxRead);
          const { pages } = inboxPage(state.notificationPage, layout, state.notifications.length);
          return pages > 1 ? { ...state, notificationPage: (state.notificationPage + 1) % pages } : state;
        }
        case "settings": return state;
        default: return reduceWatchUi(state, event);
      }
    default:
      return reduceWatchUi(state, event);
  }
}
