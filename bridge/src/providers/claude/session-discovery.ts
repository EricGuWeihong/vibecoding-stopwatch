import { execFile } from "node:child_process";
import type { SessionState } from "../../domain/session.ts";
import type { WatchTaskRow, WatchTaskStatus } from "../../../../shared/watch-ui/model.ts";
import { safeTaskTitle, timestampToIso, type ProviderSessionDiscovery } from "../discovery.ts";
import { readClaudeDesktopSessions, readClaudeDesktopSessionTitles,
         type ClaudeDesktopSession } from "./desktop-session-titles.ts";
import { readClaudeTranscriptTitles } from "./transcript-titles.ts";
import { resolveClaudeExecutable } from "./cli-capability.ts";

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
}

export type ProcessRunner = (
  executable: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ProcessResult>;

interface ClaudeAgentRecord {
  readonly kind: "background" | "interactive";
  readonly startedAt: string;
  readonly sessionId: string;
  readonly name: string | null;
  readonly state: "done" | "active";
  /** Traced through the process tree to the application hosting the session. */
  readonly pid: number | null;
}

export const execFileRunner: ProcessRunner = async (executable, args, timeoutMs) =>
  await new Promise((resolve) => {
    execFile(executable, [...args], { encoding: "utf8", timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: stdout ?? "" });
    });
  });

// Shape confirmed against `claude agents --json [--all]` on CLI 2.1.233:
//
//   background:  { id, cwd, kind, startedAt, sessionId, state }
//   interactive: { pid, cwd, kind, startedAt, sessionId, name }
//
// The previous version required a numeric `pid` and a `status` of
// idle|waiting|busy. The CLI emits neither: background sessions identify
// themselves with a string `id` and report `state`, interactive sessions carry
// no state field at all. Every record therefore failed validation and the Watch
// showed no Claude tasks - with `available: true`, so it read as "connected but
// nothing running" rather than as a parse failure.
function parseAgent(value: unknown): ClaudeAgentRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const agent = value as Record<string, unknown>;
  if (agent.kind !== "background" && agent.kind !== "interactive") return null;
  // sessionId is the identity on both shapes; pid/id are incidental.
  if (typeof agent.sessionId !== "string" || !agent.sessionId.trim()) return null;
  const startedAt = timestampToIso(agent.startedAt);
  if (!startedAt) return null;
  if (agent.name !== undefined && agent.name !== null && typeof agent.name !== "string") return null;
  // "done" is the only terminal value observed. Anything else - an unrecognised
  // state, or the absent state of a live interactive session - counts as active:
  // showing a running session is recoverable, dropping a real one is not.
  const state = agent.state === "done" ? "done" : "active";
  return {
    kind: agent.kind,
    startedAt,
    sessionId: agent.sessionId,
    name: typeof agent.name === "string" ? agent.name : null,
    state,
    pid: typeof agent.pid === "number" && Number.isInteger(agent.pid) && agent.pid > 0
      ? agent.pid : null,
  };
}

// The idle/waiting/busy split the old mapping drew is not available: the CLI
// never reports it, so the distinction was unreachable in practice.
function projectStatus(state: ClaudeAgentRecord["state"]): Pick<SessionState, "execution" | "attention"> & { readonly taskStatus: WatchTaskStatus } {
  if (state === "done") return { execution: "idle", attention: "none", taskStatus: "done" };
  return { execution: "running", attention: "none", taskStatus: "running" };
}

export function parseClaudeAgentsJson(
  stdout: string,
  hostId: string,
  desktopTitles: ReadonlyMap<string, string> = new Map(),
  transcriptTitles: ReadonlyMap<string, string> = new Map(),
  desktopSessions: readonly ClaudeDesktopSession[] = [],
): ProviderSessionDiscovery {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return { provider: "claude", available: false, sessions: [], tasks: [], skippedCount: 0, reason: "invalid_output" };
  }
  if (!Array.isArray(payload)) {
    return { provider: "claude", available: false, sessions: [], tasks: [], skippedCount: 0, reason: "invalid_output" };
  }
  const sessions: SessionState[] = [];
  const tasks: WatchTaskRow[] = [];
  let skippedCount = 0;
  for (const value of payload) {
    const agent = parseAgent(value);
    if (!agent) {
      skippedCount += 1;
      continue;
    }
    const projection = projectStatus(agent.state);
    sessions.push({
      hostId,
      provider: "claude",
      sessionId: agent.sessionId,
      ownership: agent.kind === "background" ? "importable" : "observed",
      connectivity: "online",
      execution: projection.execution,
      outcome: "none",
      attention: projection.attention,
      delivery: "accepted",
      updatedAt: agent.startedAt,
      ...(agent.pid === null ? {} : { localPid: agent.pid }),
    });
    tasks.push({
      id: `claude:${hostId}:${agent.sessionId}`,
      hostId,
      provider: "claude",
      sessionId: agent.sessionId,
      // Three sources, weakest last. The desktop title names the conversation;
      // the transcript's opening message describes it; the CLI nickname only
      // names the process, which is what a terminal session would otherwise
      // show in a list whose purpose is choosing a conversation.
      title: safeTaskTitle(desktopTitles.get(agent.sessionId) ??
                           transcriptTitles.get(agent.sessionId) ?? agent.name,
                           agent.kind === "background" ? "Claude background task" : "Claude session"),
      status: projection.taskStatus,
      updatedAt: agent.startedAt,
    });
  }
  // A conversation the wearer left open in Claude Desktop has no CLI process and
  // never appears in `claude agents --json`, so listing only agents hid most of
  // what the desktop actually shows. These are observed: the desktop publishes a
  // link that opens one, but nothing to approve or interrupt through.
  const cliSessionIds = new Set(sessions.map((session) => session.sessionId));
  for (const desktop of desktopSessions) {
    if (desktop.cliSessionId && cliSessionIds.has(desktop.cliSessionId)) continue;
    const updatedAt = desktop.lastActivityAt;
    if (!updatedAt) continue;
    const sessionId = desktop.navigationSessionId ?? desktop.desktopSessionId;
    sessions.push({
      hostId,
      provider: "claude",
      sessionId,
      ownership: "observed",
      connectivity: "online",
      execution: "idle",
      outcome: "none",
      attention: "none",
      delivery: "accepted",
      updatedAt,
    });
    tasks.push({
      id: `claude:${hostId}:${sessionId}`,
      hostId,
      provider: "claude",
      sessionId,
      title: safeTaskTitle(desktop.title, "Claude conversation"),
      status: "done",
      updatedAt,
    });
  }
  return { provider: "claude", available: true, sessions, tasks, skippedCount };
}

export async function discoverClaudeCliSessions(
  hostId: string,
  options: {
    readonly executable?: string;
    readonly timeoutMs?: number;
    readonly runner?: ProcessRunner;
    readonly desktopTitles?: ReadonlyMap<string, string>;
    readonly transcriptTitles?: ReadonlyMap<string, string>;
    readonly desktopSessions?: readonly ClaudeDesktopSession[];
    readonly preferDesktopSessions?: boolean;
  } = {},
): Promise<ProviderSessionDiscovery> {
  const desktopSessions = options.desktopSessions ?? readClaudeDesktopSessions();
  if (options.preferDesktopSessions ?? process.platform === "win32") {
    // Windows navigates the visible Desktop task through UI Automation using
    // the application's stable local_<id>. The /resume CLI route can take over
    // 30 seconds and may import a different representation of the conversation.
    const navigable = desktopSessions.map((session) => ({
      ...session,
      navigationSessionId: session.desktopSessionId,
    }));
    return parseClaudeAgentsJson("[]", hostId, new Map(), new Map(), navigable);
  }
  const runner = options.runner ?? execFileRunner;
  const result = await runner(options.executable ?? resolveClaudeExecutable(), ["agents", "--json"], options.timeoutMs ?? 5_000);
  if (result.exitCode !== 0) {
    return { provider: "claude", available: false, sessions: [], tasks: [], skippedCount: 0, reason: "command_unavailable" };
  }
  return parseClaudeAgentsJson(result.stdout, hostId,
                               options.desktopTitles ?? readClaudeDesktopSessionTitles(),
                               options.transcriptTitles ?? readClaudeTranscriptTitles(),
                               desktopSessions);
}
