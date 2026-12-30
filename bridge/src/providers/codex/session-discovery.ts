import type { SessionState } from "../../domain/session.ts";
import type { WatchTaskRow, WatchTaskStatus } from "../../../../shared/watch-ui/model.ts";
import { safeTaskTitle, unixSecondsToIso, type ProviderSessionDiscovery } from "../discovery.ts";
import { CodexAppServerClient, type CodexAppServerClientOptions } from "./app-server-client.ts";
import { readCodexRolloutLifecycle, type CodexRolloutLifecycle } from "./rollout-lifecycle.ts";

type CodexThreadStatus =
  | { readonly type: "notLoaded" }
  | { readonly type: "idle" }
  | { readonly type: "systemError" }
  | {
      readonly type: "active";
      readonly activeFlags: readonly ("waitingOnApproval" | "waitingOnUserInput")[];
    };

interface CodexThreadListItem {
  readonly id: string;
  readonly preview: string;
  readonly name: string | null;
  readonly updatedAt: number;
  readonly status: CodexThreadStatus;
  readonly path: string | null;
}

interface CodexThreadListResponse {
  readonly data: readonly unknown[];
  readonly nextCursor: string | null;
}

export interface CodexThreadListClient {
  request<T>(method: string, params?: Readonly<Record<string, unknown>>): Promise<T>;
}

function parseStatus(value: unknown): CodexThreadStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const status = value as Record<string, unknown>;
  if (status.type === "notLoaded" || status.type === "idle" || status.type === "systemError") {
    return { type: status.type };
  }
  if (status.type !== "active" || !Array.isArray(status.activeFlags)) return null;
  const flags = status.activeFlags.filter(
    (flag): flag is "waitingOnApproval" | "waitingOnUserInput" =>
      flag === "waitingOnApproval" || flag === "waitingOnUserInput",
  );
  if (flags.length !== status.activeFlags.length) return null;
  return { type: "active", activeFlags: flags };
}

function parseThread(value: unknown): CodexThreadListItem | null {
  if (typeof value !== "object" || value === null) return null;
  const thread = value as Record<string, unknown>;
  const status = parseStatus(thread.status);
  if (typeof thread.id !== "string" || !thread.id.trim() || !status) return null;
  if (typeof thread.updatedAt !== "number" || !unixSecondsToIso(thread.updatedAt)) return null;
  if (typeof thread.preview !== "string") return null;
  if (thread.name !== null && typeof thread.name !== "string") return null;
  if (thread.path !== undefined && thread.path !== null && typeof thread.path !== "string") return null;
  return {
    id: thread.id,
    preview: thread.preview,
    name: thread.name,
    updatedAt: thread.updatedAt,
    status,
    path: typeof thread.path === "string" ? thread.path : null,
  };
}

function projectStatus(status: CodexThreadStatus, lifecycle: CodexRolloutLifecycle): Pick<SessionState, "connectivity" | "execution" | "outcome" | "attention"> & { readonly taskStatus: WatchTaskStatus } {
  if (status.type === "systemError") {
    return { connectivity: "online", execution: "terminal", outcome: "error", attention: "blocked", taskStatus: "attention" };
  }
  if (status.type === "notLoaded") {
    if (lifecycle === "running") {
      return { connectivity: "online", execution: "running", outcome: "none", attention: "none", taskStatus: "running" };
    }
    return { connectivity: "stale", execution: "idle", outcome: "none", attention: "none", taskStatus: "done" };
  }
  if (status.type === "idle") {
    return { connectivity: "online", execution: "idle", outcome: "none", attention: "none", taskStatus: "done" };
  }
  if (status.activeFlags.includes("waitingOnApproval")) {
    return { connectivity: "online", execution: "waiting", outcome: "none", attention: "needs_approval", taskStatus: "attention" };
  }
  if (status.activeFlags.includes("waitingOnUserInput")) {
    return { connectivity: "online", execution: "waiting", outcome: "none", attention: "needs_user", taskStatus: "attention" };
  }
  return { connectivity: "online", execution: "running", outcome: "none", attention: "none", taskStatus: "running" };
}

export async function discoverCodexThreads(
  client: CodexThreadListClient,
  hostId: string,
  options: {
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly nowMs?: number;
    readonly readRolloutLifecycle?: (path: string, nowMs: number) => Promise<CodexRolloutLifecycle>;
  } = {},
): Promise<ProviderSessionDiscovery> {
  try {
    const response = await client.request<CodexThreadListResponse>("thread/list", {
      limit: options.limit ?? 50,
      cursor: options.cursor ?? null,
      sortKey: "updated_at",
      sortDirection: "desc",
      useStateDbOnly: true,
      sourceKinds: ["cli", "vscode", "appServer"],
    });
    if (!response || !Array.isArray(response.data)) {
      return { provider: "codex", available: false, sessions: [], tasks: [], skippedCount: 0, reason: "invalid_output" };
    }
    const sessions: SessionState[] = [];
    const tasks: WatchTaskRow[] = [];
    let skippedCount = 0;
    const parsed = response.data.map(parseThread);
    const lifecycleReader = options.readRolloutLifecycle ?? readCodexRolloutLifecycle;
    const lifecycleByIndex = await Promise.all(parsed.map(async (thread) => {
      if (!thread || thread.status.type !== "notLoaded" || !thread.path) return "unknown" as const;
      return await lifecycleReader(thread.path, options.nowMs ?? Date.now());
    }));
    for (let index = 0; index < parsed.length; index += 1) {
      const thread = parsed[index];
      if (!thread) {
        skippedCount += 1;
        continue;
      }
      const updatedAt = unixSecondsToIso(thread.updatedAt)!;
      const projection = projectStatus(thread.status, lifecycleByIndex[index] ?? "unknown");
      sessions.push({
        hostId,
        provider: "codex",
        sessionId: thread.id,
        ownership: "observed",
        connectivity: projection.connectivity,
        execution: projection.execution,
        outcome: projection.outcome,
        attention: projection.attention,
        delivery: "accepted",
        updatedAt,
      });
      tasks.push({
        id: `codex:${hostId}:${thread.id}`,
        hostId,
        provider: "codex",
        sessionId: thread.id,
        title: safeTaskTitle(thread.name, safeTaskTitle(thread.preview, "Codex task")),
        status: projection.taskStatus,
        updatedAt,
        ...(projection.attention === "needs_approval" ? { attentionKind: "approval" as const }
          : projection.attention === "needs_user" ? { attentionKind: "input" as const }
          // `blocked` comes only from a `systemError` thread: the run failed.
          : projection.attention === "blocked" ? { attentionKind: "error" as const } : {}),
      });
    }
    return {
      provider: "codex",
      available: true,
      sessions,
      tasks,
      skippedCount,
      nextCursor: typeof response.nextCursor === "string" ? response.nextCursor : null,
    };
  } catch {
    return { provider: "codex", available: false, sessions: [], tasks: [], skippedCount: 0, reason: "provider_error" };
  }
}

export async function discoverCodexAppServerSessions(
  hostId: string,
  options: CodexAppServerClientOptions = {},
): Promise<ProviderSessionDiscovery> {
  const client = new CodexAppServerClient(options);
  try {
    await client.request("initialize", {
      clientInfo: { name: "stopwatch-vibe-bridge", title: "StopWatch Vibe Bridge", version: "0.0.1" },
      capabilities: { experimentalApi: false },
    });
    client.notify("initialized");
    return await discoverCodexThreads(client, hostId);
  } catch {
    return { provider: "codex", available: false, sessions: [], tasks: [], skippedCount: 0, reason: "provider_error" };
  } finally {
    client.close();
  }
}
