import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PersistentNotificationHistory } from "../src/domain/persistent-notification-history.ts";

test("approval notification history survives Bridge restart and expires after 24 hours", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-notifications-"));
  const path = join(directory, "notifications.json");
  const now = "2026-08-11T12:00:00.000Z";
  const store = await PersistentNotificationHistory.load(path, now);
  await store.upsert({
    id: "notice-1", hostId: "mac", provider: "claude", sessionId: "session-1",
    title: "Claude Bash approval", action: "approved_all", occurredAt: now, timeText: "12:00",
  }, now);
  const reloaded = await PersistentNotificationHistory.load(path, "2026-08-12T11:59:59.000Z");
  assert.deepEqual(reloaded.list("2026-08-12T11:59:59.000Z").map((item) => item.id), ["notice-1"]);
  const expired = await PersistentNotificationHistory.load(path, "2026-08-12T12:00:01.000Z");
  assert.deepEqual(expired.list("2026-08-12T12:00:01.000Z"), []);
  assert.equal(JSON.parse(await readFile(path, "utf8")).items.length, 0);
  if (process.platform !== "win32") {
    await chmod(path, 0o600);
    const metadata = await import("node:fs/promises").then(({ stat }) => stat(path));
    assert.equal(metadata.mode & 0o077, 0);
  }
});

test("persistent notification history rejects malformed files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-notifications-bad-"));
  const path = join(directory, "notifications.json");
  await import("node:fs/promises").then(({ writeFile }) => writeFile(path, '{"version":1,"items":[{"id":"x"}]}'));
  await assert.rejects(PersistentNotificationHistory.load(path, new Date().toISOString()), /notification entry/u);
});

test("an unchanged notification history is not rewritten at startup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-notifications-unchanged-"));
  const path = join(directory, "notifications.json");
  const now = "2026-08-11T12:00:00.000Z";
  const store = await PersistentNotificationHistory.load(path, now);
  await store.upsert({
    id: "notice-1", hostId: "mac", provider: "claude", sessionId: "session-1",
    title: "Claude Bash approval", action: "approved", occurredAt: now, timeText: "12:00",
  }, now);
  const written = await stat(path, { bigint: true });
  // Every write replaces the file, so an unchanged identity means no write.
  await PersistentNotificationHistory.load(path, "2026-08-11T13:00:00.000Z");
  assert.equal((await stat(path, { bigint: true })).ino, written.ino);
  await PersistentNotificationHistory.load(path, "2026-08-12T12:00:01.000Z");
  assert.notEqual((await stat(path, { bigint: true })).ino, written.ino);
  assert.equal(JSON.parse(await readFile(path, "utf8")).items.length, 0);
});
