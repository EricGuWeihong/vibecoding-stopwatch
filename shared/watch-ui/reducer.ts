import type { ProviderId } from "../../bridge/src/domain/session.ts";
import type { WatchScreen, WatchUiState } from "./model.ts";
import type { WatchDataSnapshot } from "./snapshot.ts";

export type WatchUiEvent =
  | { readonly type: "provider.select"; readonly provider: ProviderId }
  | { readonly type: "provider.swipe"; readonly direction: "left" | "right" }
  | { readonly type: "snapshot.apply"; readonly snapshot: WatchDataSnapshot }
  | { readonly type: "drawer.pull_down" }
  | { readonly type: "drawer.pull_up" }
  | { readonly type: "drawer.close" }
  | { readonly type: "shoulder.left" }
  | { readonly type: "shoulder.right" }
  | { readonly type: "shoulder.ab_hold" }
  | { readonly type: "recording.tick"; readonly seconds?: number }
  | { readonly type: "recording.processed"; readonly draft: string }
  | { readonly type: "task.select"; readonly taskId: string }
  | { readonly type: "task.open"; readonly taskId: string }
  | { readonly type: "notification.open"; readonly notificationId: string }
  | { readonly type: "desktop.focus_acknowledge" }
  | { readonly type: "approval.show"; readonly taskId?: string }
  | { readonly type: "approval.approve_all" }
  | { readonly type: "turn.interrupt" }
  | { readonly type: "pet.tap" }
  | { readonly type: "pet.settle" }
  | { readonly type: "native_home.acknowledge" };

function withScreen(state: WatchUiState, screen: WatchScreen): WatchUiState {
  const returnScreen =
    screen === "tasks" || screen === "notifications" || screen === "settings"
      ? state.screen
      : screen;
  return { ...state, screen, returnScreen };
}

const PROVIDER_ORDER: readonly ProviderId[] = ["codex", "claude", "dsh"];

function alternateProvider(provider: ProviderId, direction: "left" | "right"): ProviderId {
  const index = PROVIDER_ORDER.indexOf(provider);
  const offset = direction === "left" ? -1 : 1;
  return PROVIDER_ORDER[(index + offset + PROVIDER_ORDER.length) % PROVIDER_ORDER.length]!;
}

export function reduceWatchUi(state: WatchUiState, event: WatchUiEvent): WatchUiState {
  switch (event.type) {
    case "snapshot.apply":
      return {
        ...state,
        providers: event.snapshot.providers,
        tasks: event.snapshot.tasks,
        notifications: event.snapshot.notifications,
        approval: event.snapshot.approval,
        selectedTaskId: event.snapshot.tasks.some((task) => task.id === state.selectedTaskId)
          ? state.selectedTaskId
          : null,
        selectedNotificationId: event.snapshot.notifications.some(
          (notification) => notification.id === state.selectedNotificationId,
        ) ? state.selectedNotificationId : null,
      };
    case "provider.select":
      return { ...state, currentProvider: event.provider, selectedTaskId: null };
    case "provider.swipe":
      return { ...state, currentProvider: alternateProvider(state.currentProvider, event.direction), selectedTaskId: null };
    case "drawer.pull_down":
      if (state.screen === "settings") return { ...state, screen: state.returnScreen };
      if (state.screen === "notifications") return state;
      return { ...state, screen: "notifications", returnScreen: state.screen };
    case "drawer.pull_up":
      if (state.screen === "notifications") return { ...state, screen: state.returnScreen };
      if (state.screen === "settings") return state;
      return { ...state, screen: "settings", returnScreen: state.screen === "settings" ? state.returnScreen : state.screen };
    case "drawer.close":
      return { ...state, screen: state.returnScreen };
    case "shoulder.ab_hold":
      return { ...state, exitToNativeHomeRequested: true };
    case "native_home.acknowledge":
      return { ...state, exitToNativeHomeRequested: false };
    case "recording.tick":
      return {
        ...state,
        recordingSeconds: event.seconds ?? state.recordingSeconds + 1,
      };
    case "recording.processed":
      return {
        ...state,
        screen: "asr_review",
        returnScreen: "asr_review",
        asrDraft: event.draft,
        asrDraftSynced: true,
      };
    case "task.select":
      return { ...state, selectedTaskId: event.taskId };
    case "task.open": {
      const task = state.tasks.find(
        (candidate) => candidate.id === event.taskId && candidate.provider === state.currentProvider,
      );
      if (!task) return state;
      return {
        ...state,
        selectedTaskId: task.id,
        desktopFocusRequest: {
          source: "task",
          sourceId: task.id,
          hostId: task.hostId,
          provider: task.provider,
          sessionId: task.sessionId,
        },
        lastAction: "desktop_focus_requested",
      };
    }
    case "notification.open": {
      const notification = state.notifications.find(
        (candidate) => candidate.id === event.notificationId,
      );
      if (!notification) return state;
      return {
        ...state,
        currentProvider: notification.provider,
        selectedNotificationId: notification.id,
        desktopFocusRequest: {
          source: "notification",
          sourceId: notification.id,
          hostId: notification.hostId,
          provider: notification.provider,
          sessionId: notification.sessionId,
        },
        lastAction: "desktop_focus_requested",
      };
    }
    case "desktop.focus_acknowledge":
      return { ...state, desktopFocusRequest: null };
    case "approval.show":
      return {
        ...state,
        screen: "approval",
        returnScreen: "approval",
        selectedTaskId: event.taskId ?? state.selectedTaskId,
      };
    case "approval.approve_all":
      if (!state.approval?.allowApproveAll) return state;
      return { ...state, screen: "home", returnScreen: "home", lastAction: "approval_all" };
    case "turn.interrupt":
      return { ...state, screen: "home", returnScreen: "home", lastAction: "turn_interrupted" };
    case "pet.tap":
      if (state.screen !== "home") return state;
      return {
        ...state,
        petReaction: "happy",
        petReactionCount: state.petReactionCount + 1,
        lastAction: "pet_interacted",
      };
    case "pet.settle":
      return { ...state, petReaction: "idle" };
    case "shoulder.left":
      if (state.screen === "home") return withScreen(state, "tasks");
      if (state.screen === "recording" || state.screen === "processing") {
        return { ...state, screen: "home", returnScreen: "home", lastAction: "voice_cancelled" };
      }
      if (state.screen === "asr_review") {
        return { ...state, screen: "home", returnScreen: "home", asrDraft: "", lastAction: "draft_deleted" };
      }
      if (state.screen === "tasks" || state.screen === "notifications" || state.screen === "settings") {
        return { ...state, screen: state.returnScreen };
      }
      if (state.screen === "approval") {
        return { ...state, screen: "home", returnScreen: "home", lastAction: "approval_rejected" };
      }
      return state;
    case "shoulder.right":
      if (state.screen === "home") return withScreen(state, "recording");
      if (state.screen === "recording") {
        return { ...state, screen: "processing", returnScreen: "processing", lastAction: "voice_finished" };
      }
      if (state.screen === "asr_review") {
        return { ...state, screen: "home", returnScreen: "home", lastAction: "draft_input" };
      }
      if (state.screen === "tasks" && state.selectedTaskId) {
        const selected = state.tasks.find((task) => task.id === state.selectedTaskId);
        if (!selected || selected.provider !== state.currentProvider) return state;
        return {
          ...state,
          desktopFocusRequest: {
            source: "task",
            sourceId: selected.id,
            hostId: selected.hostId,
            provider: selected.provider,
            sessionId: selected.sessionId,
          },
          lastAction: "desktop_focus_requested",
        };
      }
      if (state.screen === "approval") {
        return { ...state, screen: "home", returnScreen: "home", lastAction: "approval_approved" };
      }
      return state;
  }
}
