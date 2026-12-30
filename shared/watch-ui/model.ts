import type { ProviderId } from "../../bridge/src/domain/session.ts";

export const WATCH_UI_PROTOCOL_VERSION = "0.1.0" as const;
export const WATCH_NOTIFICATION_RETENTION_MS = 24 * 60 * 60 * 1000;

export const WATCH_UI_TOKENS = {
  size: 466,
  shoulderStrokeWidth: 10,
  fftStrokeWidth: 3.4,
  provider: {
    codex: "#10a37f",
    claude: "#ff931e",
    dsh: "#4d6bfe",
  },
  shoulder: {
    left: "#ffd51f",
    right: "#34df7b",
  },
  status: {
    attention: "#ff5353",
    running: "#ffe01f",
    done: "#25df72",
  },
} as const;

export type WatchScreen =
  | "home"
  | "recording"
  | "processing"
  | "asr_review"
  | "tasks"
  | "notifications"
  | "settings"
  | "approval";

export type WatchTaskStatus = "attention" | "running" | "done";

/**
 * `resetsAt` / `resetText` are optional additive fields. Firmware built before
 * they existed ignores unknown snapshot keys, so adding them does not require a
 * snapshot protocol version bump and does not strand an already flashed Watch.
 * `resetText` is precomputed on the desktop because the device has no timezone
 * database and must not do calendar math on a projected snapshot.
 */
export interface QuotaReset {
  readonly resetsAt?: string;
  readonly resetText?: string;
  /**
   * Optional colour for the rail fill and figure: 1 normal, 2 high, 3 very high.
   * Used by spend rails (estimated cost for providers without a subscription
   * quota, see bridge/src/usage/daily-spend.ts). Firmware that predates it
   * ignores the key, which is why it is an optional integer and not a new mode:
   * an unknown mode makes the device reject the whole snapshot.
   */
  readonly tone?: 1 | 2 | 3;
}

export type QuotaArc =
  | ({
      readonly mode: "remaining";
      readonly label: string;
      readonly remainingRatio: number;
      readonly valueText: string;
      readonly sampledAt: string;
    } & QuotaReset)
  | ({
      readonly mode: "counter";
      readonly label: string;
      readonly valueText: string;
      readonly sampledAt: string;
    } & QuotaReset)
  /**
   * Seven days of intensity, oldest first, drawn as segments down the rail.
   *
   * Codex reports a single rate-limit window, so the opposite rail had nothing
   * to show but a cumulative counter that only ever grew. `levels` carries one
   * shade per whole day ending yesterday - 0 leaves the plain rail showing, 1..N
   * darken with the day's token count - computed on the desktop because the
   * device must not derive calendar days from a projected snapshot.
   */
  | ({
      readonly mode: "daily";
      readonly label: string;
      readonly levels: readonly number[];
      readonly valueText: string;
      readonly detailText: string;
      readonly sampledAt: string;
    } & QuotaReset)
  | ({
      readonly mode: "unavailable";
      readonly label: string;
      readonly valueText: string;
      readonly sampledAt: string | null;
    } & QuotaReset);

export interface WatchProviderSummary {
  readonly id: ProviderId;
  readonly attentionCount: number;
  readonly activeCount: number;
  readonly leftQuota: QuotaArc;
  readonly rightQuota: QuotaArc;
  readonly pet: WatchPetProfile;
}

export interface WatchPetProfile {
  readonly assetId: string;
  readonly interactionPhrases: readonly string[];
  readonly spriteSheet?: {
    readonly version: 2;
    readonly columns: number;
    readonly rows: number;
    readonly cellWidth: number;
    readonly cellHeight: number;
  };
}

/**
 * Why an `attention` row needs the wearer. Optional and additive: firmware that
 * predates it ignores the key and keeps drawing a plain attention row. It is a
 * separate field rather than a new `status` value because an unknown status
 * makes the device reject the whole snapshot.
 *
 * `completed`: the run finished and the wearer has not looked at it yet.
 * `error`: the run failed or is blocked. `reply` is no longer produced; it is
 * kept accepted so an older producer's snapshot still validates, and the
 * firmware reads it as `input`.
 */
export type WatchAttentionKind = "approval" | "question" | "reply" | "input" | "completed" | "error";
export const WATCH_ATTENTION_KINDS: readonly WatchAttentionKind[] =
  ["approval", "question", "reply", "input", "completed", "error"];

export interface WatchTaskRow {
  readonly id: string;
  readonly hostId: string;
  readonly provider: ProviderId;
  readonly sessionId: string;
  readonly title: string;
  readonly status: WatchTaskStatus;
  readonly updatedAt: string;
  /** Present only when `status === "attention"`. */
  readonly attentionKind?: WatchAttentionKind;
}

/**
 * One structured question a DSH session is waiting on, answerable from the
 * Watch. Root-level and optional in the snapshot, independent of `approval`.
 *
 * `answerable: false` carries no `items`: the device only says "answer on the
 * computer". The desktop sets it when the card carries an approval intent, needs
 * free text, has too many questions or options, or its text would be mostly
 * glyphs outside the device font. A question, option or detail longer than its
 * device field is still answerable: it is shortened with an ellipsis.
 */
export interface WatchQuestionItem {
  readonly id: string;
  readonly text: string;
  readonly header?: string;
  /** Supplementary text shown under the question (e.g. a plan-review's plan), possibly shortened with an ellipsis. */
  readonly detail?: string;
  readonly multi: boolean;
  /** Display labels with the "(Recommended)" marker removed. */
  readonly options: readonly string[];
  /** Pre-selected option indexes. Integers; at most one when `multi` is false. */
  readonly defaults: readonly number[];
}

export interface WatchQuestionPrompt {
  readonly requestId: string;
  readonly provider: "dsh";
  readonly hostId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly answerable: boolean;
  readonly items?: readonly WatchQuestionItem[];
}

export type WatchNotificationAction = "approved" | "approved_all" | "rejected" | "interrupted";

export interface WatchNotificationRow {
  readonly id: string;
  readonly hostId: string;
  readonly provider: ProviderId;
  readonly sessionId: string;
  readonly title: string;
  readonly action: WatchNotificationAction;
  readonly occurredAt: string;
  readonly timeText: string;
}

export interface WatchDesktopFocusRequest {
  readonly source: "task" | "notification";
  readonly sourceId: string;
  readonly hostId: string;
  readonly provider: ProviderId;
  readonly sessionId: string;
}

export interface WatchApprovalPrompt {
  readonly requestId: string;
  readonly provider: ProviderId;
  readonly hostId: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly title: string;
  readonly detail: string;
  readonly allowApproveAll: boolean;
}

export interface WatchUiState {
  readonly protocolVersion: typeof WATCH_UI_PROTOCOL_VERSION;
  readonly screen: WatchScreen;
  readonly returnScreen: Exclude<WatchScreen, "tasks" | "notifications" | "settings">;
  readonly currentProvider: ProviderId;
  readonly providers: Readonly<Record<ProviderId, WatchProviderSummary>>;
  readonly timeText: string;
  readonly batteryPercent: number;
  readonly batteryCharging: boolean;
  readonly recordingSeconds: number;
  readonly asrDraft: string;
  readonly asrDraftSynced: boolean;
  readonly tasks: readonly WatchTaskRow[];
  readonly notifications: readonly WatchNotificationRow[];
  readonly selectedTaskId: string | null;
  readonly selectedNotificationId: string | null;
  readonly desktopFocusRequest: WatchDesktopFocusRequest | null;
  readonly approval: WatchApprovalPrompt | null;
  readonly petReaction: "idle" | "happy";
  readonly petReactionCount: number;
  readonly exitToNativeHomeRequested: boolean;
  readonly lastAction:
    | "none"
    | "voice_cancelled"
    | "voice_finished"
    | "draft_deleted"
    | "draft_input"
    | "approval_rejected"
    | "approval_approved"
    | "approval_all"
    | "turn_interrupted"
    | "pet_interacted"
    | "desktop_focus_requested";
}

export function clampRatio(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function providerColor(provider: ProviderId): string {
  return WATCH_UI_TOKENS.provider[provider];
}

export function tasksForProvider(
  tasks: readonly WatchTaskRow[],
  provider: ProviderId,
): readonly WatchTaskRow[] {
  return tasks.filter((task) => task.provider === provider);
}

export function retainRecentNotifications(
  notifications: readonly WatchNotificationRow[],
  nowIso: string,
  retentionMs = WATCH_NOTIFICATION_RETENTION_MS,
): readonly WatchNotificationRow[] {
  const now = Date.parse(nowIso);
  if (!Number.isFinite(now) || retentionMs <= 0) return [];
  return notifications
    .filter((notification) => {
      const occurredAt = Date.parse(notification.occurredAt);
      return Number.isFinite(occurredAt) && occurredAt <= now && occurredAt >= now - retentionMs;
    })
    .toSorted((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt));
}

export function createDemoWatchUiState(): WatchUiState {
  const sampledAt = "2026-08-10T23:24:00+08:00";
  return {
    protocolVersion: WATCH_UI_PROTOCOL_VERSION,
    screen: "home",
    returnScreen: "home",
    currentProvider: "codex",
    providers: {
      codex: {
        id: "codex",
        attentionCount: 2,
        activeCount: 2,
        leftQuota: {
          mode: "remaining",
          label: "WEEK",
          remainingRatio: 0.33,
          valueText: "33% LEFT",
          sampledAt,
        },
        rightQuota: {
          mode: "remaining",
          label: "MONTH",
          remainingRatio: 0.72,
          valueText: "72% LEFT",
          sampledAt,
        },
        pet: {
          assetId: "codex.pet.redpanda",
          interactionPhrases: ["READY TO CODE!", "HELLO!", "LET'S BUILD!"],
          spriteSheet: { version: 2, columns: 8, rows: 11, cellWidth: 192, cellHeight: 208 },
        },
      },
      claude: {
        id: "claude",
        attentionCount: 3,
        activeCount: 4,
        leftQuota: {
          mode: "remaining",
          label: "WEEK",
          remainingRatio: 0.61,
          valueText: "61% LEFT",
          sampledAt,
        },
        rightQuota: {
          mode: "unavailable",
          label: "MONTH",
          valueText: "N/A",
          sampledAt: null,
        },
        pet: {
          assetId: "claude.buddy.default",
          interactionPhrases: ["READY!", "HELLO!", "LET'S THINK!"],
        },
      },
      dsh: {
        id: "dsh",
        attentionCount: 0,
        activeCount: 1,
        leftQuota: {
          mode: "unavailable",
          label: "WEEK",
          valueText: "N/A",
          sampledAt: null,
        },
        rightQuota: {
          mode: "unavailable",
          label: "MONTH",
          valueText: "N/A",
          sampledAt: null,
        },
        pet: {
          assetId: "dsh.pet.whale",
          interactionPhrases: ["DSH READY!", "HELLO!", "LET'S BUILD!"],
        },
      },
    },
    timeText: "23:24",
    batteryPercent: 86,
    batteryCharging: true,
    recordingSeconds: 12,
    asrDraft:
      "Fix the login test failure. Keep existing API names unchanged. Run auth and integration checks. If a check fails, summarize the cause before changing code.",
    asrDraftSynced: true,
    tasks: [
      { id: "claude-api", hostId: "work-pc", provider: "claude", sessionId: "claude-api", title: "API error", status: "attention", updatedAt: sampledAt },
      { id: "codex-auth", hostId: "personal-mac", provider: "codex", sessionId: "codex-auth", title: "Auth tests", status: "running", updatedAt: sampledAt },
      { id: "codex-docs", hostId: "personal-mac", provider: "codex", sessionId: "codex-docs", title: "Docs done", status: "done", updatedAt: sampledAt },
      { id: "claude-build", hostId: "work-pc", provider: "claude", sessionId: "claude-build", title: "Build", status: "running", updatedAt: sampledAt },
      { id: "claude-review", hostId: "work-pc", provider: "claude", sessionId: "claude-review", title: "Review hooks", status: "done", updatedAt: sampledAt },
    ],
    notifications: [
      { id: "notice-1", hostId: "work-pc", provider: "claude", sessionId: "claude-api", title: "Network access", action: "rejected", occurredAt: "2026-08-10T23:18:00+08:00", timeText: "23:18" },
      { id: "notice-2", hostId: "personal-mac", provider: "codex", sessionId: "codex-auth", title: "Run auth tests", action: "approved", occurredAt: "2026-08-10T23:12:00+08:00", timeText: "23:12" },
      { id: "notice-3", hostId: "personal-mac", provider: "codex", sessionId: "codex-docs", title: "Edit API client", action: "approved_all", occurredAt: "2026-08-10T22:58:00+08:00", timeText: "22:58" },
      { id: "notice-4", hostId: "work-pc", provider: "claude", sessionId: "claude-build", title: "Integration task", action: "interrupted", occurredAt: "2026-08-10T22:41:00+08:00", timeText: "22:41" },
    ],
    selectedTaskId: null,
    selectedNotificationId: null,
    desktopFocusRequest: null,
    approval: {
      requestId: "approval-demo-1",
      provider: "claude",
      hostId: "work-pc",
      sessionId: "claude-build",
      turnId: "turn-demo-1",
      title: "Run integration tests?",
      detail: "The active Claude task requests command execution.",
      allowApproveAll: false,
    },
    petReaction: "idle",
    petReactionCount: 0,
    exitToNativeHomeRequested: false,
    lastAction: "none",
  };
}
