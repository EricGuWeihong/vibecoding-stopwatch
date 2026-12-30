import { safeTaskTitle } from "../discovery.ts";
import type { DshCompanionSessions } from "./companion-client.ts";

// Metadata only, from the authenticated official Desktop renderer. No CLI,
// filesystem/history scan, or third-party executable fallback.
export function projectDshDesktopSessions(snapshot: DshCompanionSessions) {
  return snapshot.sessions.map(row => ({ ...row, title: safeTaskTitle(row.title, row.sessionId) }));
}
