import {
  WATCH_ATTENTION_KINDS,
  type WatchApprovalPrompt,
  type WatchNotificationRow,
  type WatchProviderSummary,
  type WatchQuestionPrompt,
  type WatchTaskRow,
} from "./model.ts";
import { isProviderId, type ProviderId } from "../../bridge/src/domain/session.ts";

export const WATCH_DATA_SNAPSHOT_VERSION = "0.2.0" as const;
export const WATCH_SNAPSHOT_MAX_TASKS = 16;
export const WATCH_SNAPSHOT_MAX_NOTIFICATIONS = 16;
export const WATCH_SNAPSHOT_MAX_PET_PHRASES = 8;

/** Device field capacities for the optional `question` object, in UTF-8 bytes. */
export const WATCH_QUESTION_LIMITS = {
  maxItems: 4,
  maxOptions: 4,
  requestIdBytes: 160,
  titleBytes: 160,
  itemIdBytes: 64,
  textBytes: 480,
  detailBytes: 480,
  headerBytes: 48,
  optionBytes: 96,
} as const;

/** The desktop window a dictation Send would land in. */
export interface WatchActiveWindow {
  readonly app: string;
  readonly bundleId: string;
  /**
   * The Bridge that owns this window. Carried here because it is the only host
   * identity a Watch can learn when the snapshot has no tasks at all - which is
   * exactly the fresh-machine case where plain dictation matters most.
   */
  readonly hostId: string;
}

/**
 * Desktop-owned state sent to the Watch over either Wi-Fi or BLE.
 * Device-owned time, battery, charging and interaction state are intentionally excluded.
 */
export interface WatchDataSnapshot {
  readonly protocolVersion: typeof WATCH_DATA_SNAPSHOT_VERSION;
  readonly generatedAt: string;
  readonly controllerLeaseEpoch: number;
  readonly providers: Readonly<Record<ProviderId, WatchProviderSummary>>;
  readonly tasks: readonly WatchTaskRow[];
  readonly notifications: readonly WatchNotificationRow[];
  readonly approval: WatchApprovalPrompt | null;
  /**
   * Additive and optional: firmware built before this field existed ignores
   * unknown snapshot keys, so adding it strands no already-flashed Watch and
   * needs no protocol version bump. Absent on platforms with no input helper.
   */
  readonly activeWindow?: WatchActiveWindow | null;
  /**
   * Providers that can actually accept dictated text right now, e.g.
   * `["codex", "window"]`. The Watch used to assume every listed session was a
   * possible voice target, so picking a Claude task produced a submit that was
   * certain to fail. Additive and optional: firmware built before this field
   * keeps its old assumption rather than losing a target it can still reach.
   */
  readonly inputTargets?: readonly string[];
  /**
   * A structured DSH question the wearer can answer. Additive and optional like
   * the fields above; omitted when nothing is waiting. Independent of `approval`.
   */
  readonly question?: WatchQuestionPrompt | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const utf8 = new TextEncoder();

/** Wire text is measured the way the Watch measures it. */
export function watchTextBytes(value: string): number {
  return utf8.encode(value).length;
}

// The device stores every wire string in a fixed char array and copies it with
// strlen, so a bound expressed in JavaScript string length is the wrong unit: a
// 72-character CJK title is 202 UTF-8 bytes and overflows a 161-byte field. The
// device also rejects CR/LF outright. Either one makes the device discard the
// whole snapshot, so both are enforced here, where the desktop can still fix
// the text instead of leaving the Watch permanently offline.
function isNonEmptyString(value: unknown, max = 512): value is string {
  return typeof value === "string" && value.length > 0 &&
    watchTextBytes(value) <= max && !/[\r\n]/u.test(value);
}

/**
 * Fit free text into a device field: fold CR/LF away, then cut on a code point
 * boundary so the result is never invalid UTF-8 mid-sequence.
 */
export function sanitizeWatchText(value: string, maxBytes: number): string {
  const folded = value.replace(/[\r\n\t]+/gu, " ").replace(/ {2,}/gu, " ").trim();
  if (watchTextBytes(folded) <= maxBytes) return folded;
  let bytes = 0;
  let out = "";
  for (const character of folded) {
    const size = watchTextBytes(character);
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += character;
  }
  return out.trimEnd();
}

function isProviderSummary(value: unknown, provider: ProviderId): boolean {
  if (!isRecord(value) || value.id !== provider) return false;
  if (!Number.isInteger(value.attentionCount) || Number(value.attentionCount) < 0) return false;
  if (!Number.isInteger(value.activeCount) || Number(value.activeCount) < 0) return false;
  const validQuota = (quota: unknown): boolean => {
    if (!isRecord(quota) || !isNonEmptyString(quota.label, 16) ||
        !isNonEmptyString(quota.valueText, 24)) return false;
    if (quota.resetsAt !== undefined &&
        (!isNonEmptyString(quota.resetsAt, 64) || !Number.isFinite(Date.parse(String(quota.resetsAt))))) return false;
    if (quota.resetText !== undefined && !isNonEmptyString(quota.resetText, 24)) return false;
    if (quota.tone !== undefined && quota.tone !== 1 && quota.tone !== 2 && quota.tone !== 3) return false;
    if (quota.mode === "remaining") {
      return typeof quota.remainingRatio === "number" && Number.isFinite(quota.remainingRatio) &&
        quota.remainingRatio >= 0 && quota.remainingRatio <= 1 &&
        isNonEmptyString(quota.sampledAt, 64) && Number.isFinite(Date.parse(quota.sampledAt));
    }
    if (quota.mode === "counter") {
      return isNonEmptyString(quota.sampledAt, 64) && Number.isFinite(Date.parse(quota.sampledAt));
    }
    if (quota.mode === "daily") {
      return Array.isArray(quota.levels) && quota.levels.length === 7 &&
        quota.levels.every((level) => Number.isInteger(level) && Number(level) >= 0 && Number(level) <= 9) &&
        isNonEmptyString(quota.detailText, 24) &&
        isNonEmptyString(quota.sampledAt, 64) && Number.isFinite(Date.parse(quota.sampledAt));
    }
    return quota.mode === "unavailable" && quota.sampledAt === null;
  };
  const validSpriteSheet = value.pet && isRecord(value.pet) && (value.pet.spriteSheet === undefined ||
    (isRecord(value.pet.spriteSheet) && value.pet.spriteSheet.version === 2 &&
      [value.pet.spriteSheet.columns, value.pet.spriteSheet.rows, value.pet.spriteSheet.cellWidth, value.pet.spriteSheet.cellHeight]
        .every((entry) => Number.isInteger(entry) && Number(entry) > 0 && Number(entry) <= 4096)));
  return validQuota(value.leftQuota) && validQuota(value.rightQuota) && isRecord(value.pet) && validSpriteSheet &&
    isNonEmptyString(value.pet.assetId, 128) && Array.isArray(value.pet.interactionPhrases) &&
    value.pet.interactionPhrases.length > 0 &&
    value.pet.interactionPhrases.length <= WATCH_SNAPSHOT_MAX_PET_PHRASES &&
    value.pet.interactionPhrases.every((phrase) => isNonEmptyString(phrase, 64));
}

function isTask(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.id, 160) && isNonEmptyString(value.hostId, 96) &&
    isProviderId(value.provider) &&
    isNonEmptyString(value.sessionId, 256) && isNonEmptyString(value.title, 160) &&
    (value.status === "attention" || value.status === "running" || value.status === "done") &&
    isNonEmptyString(value.updatedAt, 64) &&
    (value.attentionKind === undefined ||
      (value.status === "attention" && WATCH_ATTENTION_KINDS.includes(value.attentionKind as never)));
}

function isQuestionItem(value: unknown): boolean {
  const limits = WATCH_QUESTION_LIMITS;
  if (!isRecord(value) || !isNonEmptyString(value.id, limits.itemIdBytes) ||
      !isNonEmptyString(value.text, limits.textBytes) || typeof value.multi !== "boolean" ||
      (value.header !== undefined && !isNonEmptyString(value.header, limits.headerBytes)) ||
      (value.detail !== undefined && !isNonEmptyString(value.detail, limits.detailBytes)) ||
      !Array.isArray(value.options) || value.options.length < 1 || value.options.length > limits.maxOptions ||
      !value.options.every((option) => isNonEmptyString(option, limits.optionBytes)) ||
      !Array.isArray(value.defaults)) return false;
  const options = value.options.length;
  const defaults = value.defaults;
  return defaults.length <= (value.multi ? options : 1) &&
    defaults.every((index) => Number.isSafeInteger(index) && Number(index) >= 0 && Number(index) < options) &&
    new Set(defaults).size === defaults.length;
}

function isQuestion(value: unknown): boolean {
  const limits = WATCH_QUESTION_LIMITS;
  if (!isRecord(value) || !isNonEmptyString(value.requestId, limits.requestIdBytes) ||
      value.provider !== "dsh" || !isNonEmptyString(value.hostId, 96) ||
      !isNonEmptyString(value.sessionId, 256) || !isNonEmptyString(value.title, limits.titleBytes) ||
      typeof value.answerable !== "boolean") return false;
  if (!value.answerable) return value.items === undefined;
  return Array.isArray(value.items) && value.items.length >= 1 && value.items.length <= limits.maxItems &&
    value.items.every(isQuestionItem) &&
    new Set(value.items.map((item) => (item as Record<string, unknown>).id)).size === value.items.length;
}

function isNotification(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.id, 160) && isNonEmptyString(value.hostId, 96) &&
    isProviderId(value.provider) &&
    isNonEmptyString(value.sessionId, 256) && isNonEmptyString(value.title, 160) &&
    ["approved", "approved_all", "rejected", "interrupted"].includes(String(value.action)) &&
    isNonEmptyString(value.occurredAt, 64) && isNonEmptyString(value.timeText, 32);
}

function isApproval(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.requestId, 160) &&
    isProviderId(value.provider) &&
    isNonEmptyString(value.hostId, 96) && isNonEmptyString(value.sessionId, 256) &&
    (value.turnId === null || isNonEmptyString(value.turnId, 160)) &&
    isNonEmptyString(value.title, 160) && isNonEmptyString(value.detail, 512) &&
    typeof value.allowApproveAll === "boolean";
}

export function parseWatchDataSnapshot(value: unknown): WatchDataSnapshot {
  if (!isRecord(value) || value.protocolVersion !== WATCH_DATA_SNAPSHOT_VERSION) {
    throw new Error("Unsupported Watch data snapshot version");
  }
  if (!isNonEmptyString(value.generatedAt, 64) || !Number.isFinite(Date.parse(value.generatedAt))) {
    throw new Error("Watch data snapshot has an invalid generatedAt timestamp");
  }
  if (!Number.isSafeInteger(value.controllerLeaseEpoch) || Number(value.controllerLeaseEpoch) < 0) {
    throw new Error("Watch data snapshot has an invalid controllerLeaseEpoch");
  }
  if (!isRecord(value.providers) ||
      !isProviderSummary(value.providers.codex, "codex") ||
      !isProviderSummary(value.providers.claude, "claude") ||
      !isProviderSummary(value.providers.dsh, "dsh")) {
    throw new Error("Watch data snapshot has invalid provider summaries");
  }
  if (!Array.isArray(value.tasks) || value.tasks.length > WATCH_SNAPSHOT_MAX_TASKS || !value.tasks.every(isTask)) {
    throw new Error("Watch data snapshot has invalid tasks");
  }
  if (!Array.isArray(value.notifications) || value.notifications.length > WATCH_SNAPSHOT_MAX_NOTIFICATIONS ||
      !value.notifications.every(isNotification)) {
    throw new Error("Watch data snapshot has invalid notifications");
  }
  if (value.approval !== null && !isApproval(value.approval)) {
    throw new Error("Watch data snapshot has an invalid approval");
  }
  if (value.inputTargets !== undefined &&
      !(Array.isArray(value.inputTargets) && value.inputTargets.length <= 8 &&
        value.inputTargets.every((entry) => isNonEmptyString(entry, 32)))) {
    throw new Error("Watch data snapshot has invalid inputTargets");
  }
  if (value.activeWindow !== undefined && value.activeWindow !== null &&
      !(isRecord(value.activeWindow) && isNonEmptyString(value.activeWindow.app, 64) &&
        isNonEmptyString(value.activeWindow.bundleId, 128) &&
        isNonEmptyString(value.activeWindow.hostId, 96))) {
    throw new Error("Watch data snapshot has an invalid activeWindow");
  }
  if (value.question !== undefined && value.question !== null && !isQuestion(value.question)) {
    throw new Error("Watch data snapshot has an invalid question");
  }
  return value as unknown as WatchDataSnapshot;
}
