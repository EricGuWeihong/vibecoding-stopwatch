import type { WatchCommand } from "../protocol/watch-command.ts";
import type { WatchCommandResult } from "../service/watch-exchange-service.ts";

/**
 * Commands whose effect the snapshot source applies itself (the session's row
 * leaves "needs you", the brokers are re-read, DSH is re-read at once) instead
 * of discarding the whole cache and making the next poll wait for full discovery.
 */
export function refreshesSnapshotLocally(command: WatchCommand, result: WatchCommandResult): boolean {
  return result.status === "accepted" &&
    (command.action === "question.answer" || command.action === "approval.respond" || command.action === "notice.read");
}

/** Desktop focus changes foreground UI state, not data represented in a snapshot. */
export function shouldInvalidateSnapshot(command: WatchCommand, result: WatchCommandResult): boolean {
  return result.status === "accepted" && command.action !== "desktop.session.focus" &&
    !refreshesSnapshotLocally(command, result);
}
