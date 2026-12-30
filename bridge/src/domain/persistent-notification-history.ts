import { readFile } from "node:fs/promises";

import { atomicPrivateWrite } from "../runtime/device-registry.ts";
import { NotificationHistory } from "./notification-history.ts";
import type { WatchNotificationRow } from "../../../shared/watch-ui/model.ts";

function parseNotification(value: unknown): WatchNotificationRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid notification entry");
  const item = value as Record<string, unknown>;
  const safe = (candidate: unknown, max: number): candidate is string => typeof candidate === "string" &&
    candidate.length > 0 && candidate.length <= max && !/[\x00\r\n]/u.test(candidate);
  if (Object.keys(item).sort().join(",") !== "action,hostId,id,occurredAt,provider,sessionId,timeText,title" ||
      !safe(item.id, 160) || !safe(item.hostId, 96) ||
      (item.provider !== "codex" && item.provider !== "claude" && item.provider !== "dsh") ||
      !safe(item.sessionId, 256) || !safe(item.title, 160) ||
      !["approved", "approved_all", "rejected", "interrupted"].includes(String(item.action)) ||
      !safe(item.occurredAt, 64) || !Number.isFinite(Date.parse(item.occurredAt)) || !safe(item.timeText, 32)) {
    throw new Error("Invalid notification entry fields");
  }
  return item as unknown as WatchNotificationRow;
}

export class PersistentNotificationHistory {
  readonly #path: string;
  readonly #history = new NotificationHistory();
  #writeQueue: Promise<void> = Promise.resolve();

  private constructor(path: string) { this.#path = path; }

  static async load(path: string, nowIso: string): Promise<PersistentNotificationHistory> {
    const store = new PersistentNotificationHistory(path);
    let existing: string | null = null;
    try {
      const bytes = await readFile(path);
      if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) throw new Error("Invalid notification history size");
      const value = JSON.parse(bytes.toString("utf8")) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid notification history");
      const record = value as Record<string, unknown>;
      if (Object.keys(record).sort().join(",") !== "items,version" || record.version !== 1 ||
          !Array.isArray(record.items) || record.items.length > 64) throw new Error("Invalid notification history fields");
      for (const item of record.items) store.#history.upsert(parseNotification(item), nowIso);
      existing = bytes.toString("utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    // A private write costs two PowerShell ACL checks on Windows (about 10 s of
    // Bridge startup), so the file is rewritten only when loading changed it:
    // it was missing or entries expired.
    if (existing !== store.#serialize(nowIso)) await store.#persist(nowIso);
    return store;
  }

  list(nowIso: string): readonly WatchNotificationRow[] { return this.#history.list(nowIso); }

  async upsert(notification: WatchNotificationRow, nowIso: string): Promise<void> {
    this.#history.upsert(notification, nowIso);
    await this.#persist(nowIso);
  }

  async flush(): Promise<void> { await this.#writeQueue; }

  #persist(nowIso: string): Promise<void> {
    const contents = this.#serialize(nowIso);
    this.#writeQueue = this.#writeQueue.catch(() => undefined).then(() => atomicPrivateWrite(this.#path, contents));
    return this.#writeQueue;
  }

  #serialize(nowIso: string): string {
    return `${JSON.stringify({ version: 1, items: this.#history.list(nowIso) }, null, 2)}\n`;
  }
}
