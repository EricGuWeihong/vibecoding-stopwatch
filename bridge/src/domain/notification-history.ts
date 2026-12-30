import {
  WATCH_NOTIFICATION_RETENTION_MS,
  retainRecentNotifications,
  type WatchNotificationRow,
} from "../../../shared/watch-ui/model.ts";

export class NotificationHistory {
  readonly #items = new Map<string, WatchNotificationRow>();
  readonly #retentionMs: number;

  constructor(retentionMs = WATCH_NOTIFICATION_RETENTION_MS) {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new RangeError("Notification retention must be a positive duration.");
    }
    this.#retentionMs = retentionMs;
  }

  upsert(notification: WatchNotificationRow, nowIso: string): readonly WatchNotificationRow[] {
    this.#items.set(notification.id, notification);
    return this.list(nowIso);
  }

  list(nowIso: string): readonly WatchNotificationRow[] {
    const retained = retainRecentNotifications([...this.#items.values()], nowIso, this.#retentionMs);
    const retainedIds = new Set(retained.map((notification) => notification.id));
    for (const id of this.#items.keys()) {
      if (!retainedIds.has(id)) this.#items.delete(id);
    }
    return retained;
  }

  clear(): void {
    this.#items.clear();
  }
}
