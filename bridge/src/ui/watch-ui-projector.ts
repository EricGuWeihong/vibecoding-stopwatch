import type { ApprovalRequest } from "../domain/approval.ts";
import type { ProviderId, SessionState } from "../domain/session.ts";
import {
  WATCH_UI_PROTOCOL_VERSION,
  type QuotaArc,
  type WatchPetProfile,
  type WatchNotificationRow,
  type WatchTaskRow,
  type WatchUiState,
  retainRecentNotifications,
} from "../../../shared/watch-ui/model.ts";

export interface ProviderQuotaProjection {
  readonly left: QuotaArc;
  readonly right: QuotaArc;
}

export interface WatchUiProjectionInput {
  readonly currentProvider: ProviderId;
  readonly sessions: readonly SessionState[];
  readonly tasks: readonly WatchTaskRow[];
  readonly notifications?: readonly WatchNotificationRow[];
  readonly petProfiles: Readonly<Record<ProviderId, WatchPetProfile>>;
  readonly projectedAt: string;
  readonly quotas: Readonly<Record<ProviderId, ProviderQuotaProjection>>;
  readonly timeText: string;
  readonly batteryPercent: number;
  readonly batteryCharging: boolean;
  readonly asrDraft?: string;
  readonly asrDraftSynced?: boolean;
  readonly approval?: ApprovalRequest | null;
  readonly allowApproveAll?: boolean;
}

function hasAttention(session: SessionState): boolean {
  return session.attention !== "none";
}

function isActive(session: SessionState): boolean {
  return session.execution === "starting" || session.execution === "running" || session.execution === "waiting";
}

function countFor(
  sessions: readonly SessionState[],
  provider: ProviderId,
  predicate: (session: SessionState) => boolean,
): number {
  return sessions.filter((session) => session.provider === provider && predicate(session)).length;
}

export function projectWatchUi(input: WatchUiProjectionInput): WatchUiState {
  const approval = input.approval
    ? {
        requestId: input.approval.requestId,
        provider: input.approval.provider,
        hostId: input.approval.hostId,
        sessionId: input.approval.sessionId,
        turnId: input.approval.turnId,
        title: input.approval.title,
        detail: input.approval.detail,
        allowApproveAll:
          Boolean(input.allowApproveAll) &&
          input.approval.availableDecisions.includes("approve_for_session"),
      }
    : null;

  return {
    protocolVersion: WATCH_UI_PROTOCOL_VERSION,
    screen: approval ? "approval" : "home",
    returnScreen: approval ? "approval" : "home",
    currentProvider: input.currentProvider,
    providers: {
      codex: {
        id: "codex",
        attentionCount: countFor(input.sessions, "codex", hasAttention),
        activeCount: countFor(input.sessions, "codex", isActive),
        leftQuota: input.quotas.codex.left,
        rightQuota: input.quotas.codex.right,
        pet: input.petProfiles.codex,
      },
      claude: {
        id: "claude",
        attentionCount: countFor(input.sessions, "claude", hasAttention),
        activeCount: countFor(input.sessions, "claude", isActive),
        leftQuota: input.quotas.claude.left,
        rightQuota: input.quotas.claude.right,
        pet: input.petProfiles.claude,
      },
    },
    timeText: input.timeText,
    batteryPercent: Math.max(0, Math.min(100, Math.round(input.batteryPercent))),
    batteryCharging: input.batteryCharging,
    recordingSeconds: 0,
    asrDraft: input.asrDraft ?? "",
    asrDraftSynced: input.asrDraftSynced ?? false,
    tasks: input.tasks,
    notifications: retainRecentNotifications(input.notifications ?? [], input.projectedAt),
    selectedTaskId: null,
    selectedNotificationId: null,
    desktopFocusRequest: null,
    approval,
    petReaction: "idle",
    petReactionCount: 0,
    exitToNativeHomeRequested: false,
    lastAction: "none",
  };
}
