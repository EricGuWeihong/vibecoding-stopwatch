import assert from "node:assert/strict";
import test from "node:test";

import { NotificationHistory } from "../src/domain/notification-history.ts";
import type { WatchNotificationRow } from "../../shared/watch-ui/model.ts";

function notice(id: string, occurredAt: string): WatchNotificationRow {
  return {
    id,
    hostId: "mac",
    provider: "codex",
    sessionId: "thread-1",
    title: id,
    action: "approved",
    occurredAt,
    timeText: "10:00",
  };
}

test("Notification history evicts entries older than one day and keeps newest first", () => {
  const history = new NotificationHistory();
  history.upsert(notice("expired", "2026-08-10T09:59:59+08:00"), "2026-08-11T10:00:00+08:00");
  history.upsert(notice("recent", "2026-08-11T09:00:00+08:00"), "2026-08-11T10:00:00+08:00");
  history.upsert(notice("newest", "2026-08-11T09:30:00+08:00"), "2026-08-11T10:00:00+08:00");

  assert.deepEqual(history.list("2026-08-11T10:00:00+08:00").map((item) => item.id), ["newest", "recent"]);
});

test("Notification history validates retention and supports explicit clearing", () => {
  assert.throws(() => new NotificationHistory(0), RangeError);
  const history = new NotificationHistory();
  history.upsert(notice("recent", "2026-08-11T09:00:00+08:00"), "2026-08-11T10:00:00+08:00");
  history.clear();
  assert.deepEqual(history.list("2026-08-11T10:00:00+08:00"), []);
});
