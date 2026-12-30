import { performance } from "node:perf_hooks";

import type { Attention, SessionState } from "../../domain/session.ts";
import type { WatchAttentionKind, WatchTaskRow } from "../../../../shared/watch-ui/model.ts";
import type { ProviderSessionDiscovery } from "../discovery.ts";
import type { DshCompanionClient, DshSessionWaiting } from "./companion-client.ts";
import { projectDshDesktopSessions } from "./session-discovery.ts";

export function dshAttention(waiting: DshSessionWaiting): Attention {
  return waiting === "approval" ? "needs_approval" : "needs_user";
}

/**
 * A plan review is answered like any other question, so the Watch need not tell
 * them apart. `reply` is the Companion's "finished, not yet looked at": the
 * Watch shows it as completed, not as something to answer.
 */
export function dshAttentionKind(waiting: DshSessionWaiting): WatchAttentionKind {
  if (waiting === "approval") return "approval";
  if (waiting === "question" || waiting === "plan-review") return "question";
  if (waiting === "reply") return "completed";
  return waiting;
}

export interface DshProviderDiscoveryOptions {
  readonly companion: Pick<DshCompanionClient, "health" | "sessions">;
  readonly now?: () => number;
  readonly slowThresholdMs?: number;
  readonly onTiming?: DshDiscoveryTimingObserver | null;
}

export interface DshDiscoveryTimingEvent {
  readonly event: "vibecoding.dsh.timing";
  readonly stage: "discovery";
  readonly durationMs: number;
  readonly sessionId: null;
  readonly outcome: "ok" | "failed";
}

export type DshDiscoveryTimingObserver = (event: DshDiscoveryTimingEvent) => void;

const DEFAULT_SLOW_THRESHOLD_MS = 750;

function writeDshDiscoveryTiming(event: DshDiscoveryTimingEvent): void {
  process.stderr.write(`${JSON.stringify(event)}\n`);
}

export async function discoverDshProviderSessions(
  hostId: string,
  options: DshProviderDiscoveryOptions,
): Promise<ProviderSessionDiscovery> {
  const now = options.now ?? performance.now.bind(performance);
  const startedAt = now();
  const onTiming = options.onTiming === undefined ? writeDshDiscoveryTiming : options.onTiming;
  const report = (outcome: "ok" | "failed"): void => {
    const durationMs = Math.round(Math.max(0, now() - startedAt));
    if (outcome === "ok" && durationMs < (options.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS)) return;
    try {
      onTiming?.(Object.freeze({
        event: "vibecoding.dsh.timing",
        stage: "discovery",
        durationMs,
        sessionId: null,
        outcome,
      }));
    } catch {
      // Discovery availability must not depend on diagnostics.
    }
  };
  let discovered;
  try {
    const health = await options.companion.health();
    if (!health.rendererConnected) {
      report("failed");
      return { provider: "dsh", available: false, sessions: [], tasks: [], skippedCount: 0,
        reason: "provider_error" };
    }
    if (health.applicationId !== "deepseek-harness-desktop" || health.protocolVersion !== "2") throw new Error("Wrong Desktop companion");
    discovered = projectDshDesktopSessions(await options.companion.sessions());
  } catch {
    report("failed");
    return { provider: "dsh", available: false, sessions: [], tasks: [], skippedCount: 0,
      reason: "provider_error" };
  }

  const sessions: SessionState[] = discovered.map((session) => ({
    hostId,
    provider: "dsh" as const,
    sessionId: session.sessionId,
    ownership: "observed" as const,
    connectivity: "online" as const,
    // Mirrors Codex: a session blocked on the wearer is waiting, not running.
    execution: session.waiting ? "waiting" as const : session.execution,
    outcome: "none" as const,
    attention: session.waiting ? dshAttention(session.waiting) : "none" as const,
    delivery: "draft" as const,
    updatedAt: session.updatedAt,
  }));
  const tasks: WatchTaskRow[] = discovered.map((session) => ({
    id: `dsh:${session.sessionId}`,
    hostId,
    provider: "dsh" as const,
    sessionId: session.sessionId,
    title: session.title,
    status: session.waiting ? "attention" as const
      : session.execution === "running" ? "running" as const : "done" as const,
    updatedAt: session.updatedAt,
    ...(session.waiting ? { attentionKind: dshAttentionKind(session.waiting) } : {}),
  }));
  report("ok");
  return { provider: "dsh", available: true, sessions, tasks,
    skippedCount: 0 };
}
