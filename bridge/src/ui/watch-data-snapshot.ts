import type { ApprovalRequest } from "../domain/approval.ts";
import type { SessionState } from "../domain/session.ts";
import { DEFAULT_WATCH_PET_PROFILES } from "../config/watch-profile.ts";
import type { ProviderId } from "../domain/session.ts";
import type { ProviderQuotaProjection } from "./watch-ui-projector.ts";
import {
  WATCH_ATTENTION_KINDS,
  type WatchQuestionPrompt,
  WATCH_DATA_SNAPSHOT_VERSION,
  WATCH_SNAPSHOT_MAX_NOTIFICATIONS,
  WATCH_SNAPSHOT_MAX_TASKS,
  retainRecentNotifications,
  sanitizeWatchText,
  watchTextBytes,
  type QuotaArc,
  type WatchDataSnapshot,
  type WatchNotificationRow,
  type WatchTaskRow,
  type WatchPetProfile,
} from "../../../shared/watch-ui/index.ts";

const unavailable = (label: string): QuotaArc => ({
  mode: "unavailable",
  label,
  valueText: "N/A",
  sampledAt: null,
});

function hasAttention(session: SessionState): boolean {
  return session.attention !== "none";
}

function isActive(session: SessionState): boolean {
  return session.execution === "starting" || session.execution === "running" || session.execution === "waiting";
}

export interface WatchDataSnapshotInput {
  readonly generatedAt: string;
  readonly controllerLeaseEpoch?: number;
  readonly sessions: readonly SessionState[];
  readonly tasks: readonly WatchTaskRow[];
  readonly notifications?: readonly WatchNotificationRow[];
  readonly approval?: ApprovalRequest | null;
  readonly allowApproveAll?: boolean;
  readonly quotas?: Readonly<Partial<Record<ProviderId, ProviderQuotaProjection>>>;
  readonly petProfiles?: Readonly<Record<ProviderId, WatchPetProfile>>;
  /** Already projected and bounded by projectWatchQuestion. */
  readonly question?: WatchQuestionPrompt | null;
}

/**
 * Quantises a ratio to what the device can reproduce byte for byte.
 *
 * The envelope declares `payloadLength` and the device recomputes it by
 * canonicalising the payload with ArduinoJson. JavaScript prints the double
 * nearest 1 - 0.91 as `0.08999999999999997`; ArduinoJson prints `0.09`. The two
 * canonical forms then differ by 15 bytes and the device rejects the envelope as
 * malformed - every snapshot, on every transport, with nothing wrong upstream.
 * Two decimals is also all a 466px arc can show, so nothing is lost.
 */
function wireRatio(value: number): number {
  return Math.round(value * 100) / 100;
}

function wireQuota(quota: QuotaArc): QuotaArc {
  return quota.mode === "remaining" ? { ...quota, remainingRatio: wireRatio(quota.remainingRatio) } : quota;
}

// Mirrors the device field capacities in watch_bridge_state.h (161 / 513 bytes,
// one byte of which is the terminator).
const WATCH_TEXT_TITLE_BYTES = 160;
const WATCH_TEXT_DETAIL_BYTES = 512;

function boundedTasks(tasks: readonly WatchTaskRow[]): readonly WatchTaskRow[] {
  const sorted = [...tasks].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if (sorted.length <= WATCH_SNAPSHOT_MAX_TASKS) return sorted;

  // The device has one task screen per provider. A single busy provider must
  // not consume every wire slot and make another configured profile appear
  // empty, so reserve its newest row first, whatever its status.
  const selected = (["codex", "claude", "dsh"] as const)
    .map((provider) => sorted.find((task) => task.provider === provider))
    .filter((task): task is WatchTaskRow => task !== undefined);
  // A row waiting on the wearer is the reason the Watch exists; it must not be
  // pushed off the wire by newer rows that need nothing. Attention rows come
  // next, newest first, then the rest by global recency.
  for (const task of sorted) {
    if (selected.length >= WATCH_SNAPSHOT_MAX_TASKS) break;
    if (task.status === "attention" && !selected.includes(task)) selected.push(task);
  }
  for (const task of sorted) {
    if (selected.length >= WATCH_SNAPSHOT_MAX_TASKS) break;
    if (!selected.includes(task)) selected.push(task);
  }
  return selected.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

export function projectWatchDataSnapshot(input: WatchDataSnapshotInput): WatchDataSnapshot {
  const provider = (id: ProviderId) => ({
    id,
    attentionCount: input.sessions.filter((session) => session.provider === id && hasAttention(session)).length,
    activeCount: input.sessions.filter((session) => session.provider === id && isActive(session)).length,
    leftQuota: wireQuota(input.quotas?.[id]?.left ?? unavailable("WEEK")),
    rightQuota: wireQuota(input.quotas?.[id]?.right ?? unavailable("MONTH")),
    pet: input.petProfiles?.[id] ?? DEFAULT_WATCH_PET_PROFILES[id],
  });
  // Last line of defence behind the providers: an approval whose text would
  // have to be cut to fit the device field is not sent at all. Cutting it
  // silently would let the wearer approve an operation they saw only part of.
  const approvalDetail = input.approval
    ? sanitizeWatchText(input.approval.detail, Number.MAX_SAFE_INTEGER) : "";
  const approvalShown = input.approval !== null && input.approval !== undefined &&
    approvalDetail.length > 0 && watchTextBytes(approvalDetail) <= WATCH_TEXT_DETAIL_BYTES;
  const approval = input.approval && approvalShown ? {
    requestId: input.approval.requestId,
    provider: input.approval.provider,
    hostId: input.approval.hostId,
    sessionId: input.approval.sessionId,
    turnId: input.approval.turnId,
    title: sanitizeWatchText(input.approval.title, WATCH_TEXT_TITLE_BYTES),
    detail: approvalDetail,
    allowApproveAll: Boolean(input.allowApproveAll) &&
      input.approval.availableDecisions.includes("approve_for_session"),
  } : null;

  return {
    protocolVersion: WATCH_DATA_SNAPSHOT_VERSION,
    generatedAt: input.generatedAt,
    controllerLeaseEpoch: input.controllerLeaseEpoch ?? 0,
    providers: { codex: provider("codex"), claude: provider("claude"), dsh: provider("dsh") },
    // A provider title is free text: it can be CJK, and it can carry newlines.
    // The Watch drops the entire snapshot over a single field it cannot store,
    // so one over-long task title would take the device offline for good.
    tasks: boundedTasks(input.tasks).map((task) => {
      const { attentionKind, ...row } = task;
      return {
        ...row,
        title: sanitizeWatchText(task.title, WATCH_TEXT_TITLE_BYTES),
        // Firmware validates this against a fixed list; only ever send a known
        // kind, and only on an attention row.
        ...(task.status === "attention" && attentionKind && WATCH_ATTENTION_KINDS.includes(attentionKind)
          ? { attentionKind } : {}),
      };
    }),
    notifications: retainRecentNotifications(input.notifications ?? [], input.generatedAt)
      .slice(0, WATCH_SNAPSHOT_MAX_NOTIFICATIONS)
      .map((row) => ({ ...row, title: sanitizeWatchText(row.title, WATCH_TEXT_TITLE_BYTES) })),
    approval,
    // Omitted rather than null when nothing waits, so a Bridge with no DSH
    // question produces byte-for-byte the snapshot it produced before.
    ...(input.question ? { question: input.question } : {}),
  };
}
