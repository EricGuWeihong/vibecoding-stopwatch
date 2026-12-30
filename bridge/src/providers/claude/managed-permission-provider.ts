import { randomUUID } from "node:crypto";

import { ApprovalBroker } from "../../domain/approval-broker.ts";
import { encodeApprovalOperation, fitsWatchApprovalDetail } from "../../domain/approval-detail.ts";
import type { ApprovalDecision, ApprovalKind, ApprovalRequest } from "../../domain/approval.ts";
import type { SessionState } from "../../domain/session.ts";
import type { WatchCommand } from "../../protocol/watch-command.ts";
import type { ProviderCommandAdapter } from "../../runtime/command-router.ts";
import {
  toSessionPermissionUpdates,
  toClaudeHookOutput,
  toClaudePermissionResult,
  type ClaudePermissionRequestInput,
} from "./permission-prompt.ts";

function safeText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || /[\x00\r\n]/u.test(value)) {
    throw new Error(`Invalid Claude ${name}`);
  }
  return value;
}

function plainRecord(value: unknown, name: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`Invalid Claude ${name}`);
  return value as Readonly<Record<string, unknown>>;
}

function permissionSuggestions(value: unknown): readonly Readonly<Record<string, unknown>>[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 16 || value.some((entry) =>
    typeof entry !== "object" || entry === null || Array.isArray(entry))) {
    throw new Error("Invalid Claude permission_suggestions");
  }
  return value as readonly Readonly<Record<string, unknown>>[];
}

export function parseClaudePermissionRequest(value: unknown): ClaudePermissionRequestInput {
  const input = plainRecord(value, "PermissionRequest");
  if (input.hook_event_name !== "PermissionRequest") throw new Error("Invalid Claude hook event");
  return {
    session_id: safeText(input.session_id, "session_id", 256),
    cwd: safeText(input.cwd, "cwd", 2_048),
    hook_event_name: "PermissionRequest",
    tool_name: safeText(input.tool_name, "tool_name", 128),
    tool_input: plainRecord(input.tool_input, "tool_input"),
    ...(input.permission_suggestions !== undefined
      ? { permission_suggestions: permissionSuggestions(input.permission_suggestions) }
      : {}),
  };
}

function approvalKind(toolName: string): ApprovalKind {
  if (toolName === "Bash") return "command_execution";
  if (["Write", "Edit", "NotebookEdit"].includes(toolName)) return "file_change";
  if (toolName.toLowerCase().includes("web") || toolName.toLowerCase().includes("http")) return "network_access";
  return "tool_use";
}

/** Fields that identify what a tool will touch, in the order they are shown. */
const OPERATION_FIELDS = ["file_path", "notebook_path", "path", "url", "pattern", "query"] as const;

function isCommandTool(input: ClaudePermissionRequestInput): boolean {
  return input.tool_name === "Bash" || /(?:bash|shell)/iu.test(input.tool_name) ||
    typeof input.tool_input.command === "string";
}

/**
 * The text a wearer approves, or `null` when it cannot be shown whole.
 *
 * `description` is written by the model about its own request, so it is never
 * what an approval is decided on: a command tool always shows the literal
 * `command`, other tools show the fields that name their target, and the
 * description only follows them as a note when there is room for it. Nothing is
 * truncated - an operation that does not fit the Watch field is left to the
 * desktop prompt instead of being approved from a partial view.
 */
export function claudeApprovalDetail(input: ClaudePermissionRequestInput): string | null {
  const operation: Record<string, unknown> = { tool: input.tool_name };
  if (isCommandTool(input)) {
    const command = input.tool_input.command;
    if (typeof command !== "string" || command.trim().length === 0) return null;
    operation.command = command;
  } else {
    let named = false;
    for (const key of OPERATION_FIELDS) {
      const value = input.tool_input[key];
      if (typeof value === "string" && value.length > 0) { operation[key] = value; named = true; }
    }
    // A tool with none of the known target fields is shown with its complete
    // input rather than with a summary somebody else wrote for it.
    if (!named) {
      const { description: _description, ...rest } = input.tool_input;
      operation.input = rest;
    }
  }
  operation.cwd = input.cwd;
  const required = encodeApprovalOperation(operation);
  if (!fitsWatchApprovalDetail(required)) return null;
  const description = input.tool_input.description;
  if (typeof description === "string" && description.trim().length > 0) {
    const annotated = encodeApprovalOperation({ ...operation, note: description.trim() });
    if (fitsWatchApprovalDetail(annotated)) return annotated;
  }
  return required;
}

/**
 * Returned to the Hook client when the Watch cannot show the operation. With
 * no decision in it Claude Code falls back to its own permission prompt.
 */
export const CLAUDE_DESKTOP_FALLBACK_OUTPUT: Readonly<Record<string, unknown>> = Object.freeze({
  systemMessage: "VibeCoding: this request is too long to review on the Watch. Confirm it here.",
});

const MAX_MANAGED_SESSIONS = 256;
/** The `timeout` written into the Claude Hook settings, in milliseconds. */
export const CLAUDE_HOOK_TIMEOUT_MS = 600_000;
/** Kept below the Hook timeout so the Bridge answers before Claude gives up. */
export const CLAUDE_PERMISSION_TIMEOUT_MS = 570_000;

export interface ManagedClaudePermissionOptions {
  readonly timeoutMs?: number;
  /** Reports only the tool name: the operation itself is never logged. */
  readonly onNotOffered?: (toolName: string) => void;
}

function hasSessionSuggestion(input: ClaudePermissionRequestInput): boolean {
  return toSessionPermissionUpdates(input, input.permission_suggestions).length > 0;
}

export class ManagedClaudePermissionProvider implements ProviderCommandAdapter {
  readonly provider = "claude" as const;
  readonly supportsApprovalAll = true;
  readonly broker: ApprovalBroker;
  readonly #hostId: string;
  readonly #managedSessionIds = new Set<string>();
  readonly #timeoutMs: number;
  readonly #onNotOffered: (toolName: string) => void;

  constructor(hostId: string, broker = new ApprovalBroker(), options: ManagedClaudePermissionOptions = {}) {
    this.#hostId = safeText(hostId, "hostId", 96);
    this.broker = broker;
    this.#timeoutMs = options.timeoutMs ?? CLAUDE_PERMISSION_TIMEOUT_MS;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > CLAUDE_HOOK_TIMEOUT_MS) {
      throw new Error("Claude permission timeout must not exceed the Claude Hook timeout");
    }
    this.#onNotOffered = options.onNotOffered ?? (() => undefined);
  }

  /** Bounded, most recent kept: a long-running Bridge sees an unbounded number of sessions. */
  #rememberSession(sessionId: string): void {
    this.#managedSessionIds.delete(sessionId);
    this.#managedSessionIds.add(sessionId);
    while (this.#managedSessionIds.size > MAX_MANAGED_SESSIONS) {
      const oldest = this.#managedSessionIds.values().next().value;
      if (oldest === undefined) break;
      this.#managedSessionIds.delete(oldest);
    }
  }

  get managedSessionCount(): number { return this.#managedSessionIds.size; }

  /**
   * `signal` aborts when the Hook client's connection goes away. A prompt nobody
   * is waiting for is withdrawn at once rather than left on the Watch, where an
   * approval would be recorded and then go nowhere.
   */
  async handlePermission(value: unknown, signal?: AbortSignal): Promise<Readonly<Record<string, unknown>>> {
    const input = parseClaudePermissionRequest(value);
    const detail = claudeApprovalDetail(input);
    if (detail === null) {
      this.#onNotOffered(input.tool_name);
      return CLAUDE_DESKTOP_FALLBACK_OUTPUT;
    }
    if (signal?.aborted) throw new Error("Claude Hook client disconnected");
    const requestId = `claude:${randomUUID()}`;
    const availableDecisions: ApprovalDecision[] = ["approve_once"];
    if (hasSessionSuggestion(input)) availableDecisions.push("approve_for_session");
    availableDecisions.push("reject", "cancel");
    const request: ApprovalRequest = {
      requestId,
      provider: "claude",
      hostId: this.#hostId,
      sessionId: input.session_id,
      // PermissionRequest has no turn ID. This request-scoped ID lets Watch Interrupt
      // return the official deny+interrupt Hook decision to the exact blocked prompt.
      turnId: requestId,
      itemId: input.tool_name,
      kind: approvalKind(input.tool_name),
      title: `Claude ${input.tool_name} approval`.slice(0, 160),
      detail,
      risk: "unknown",
      availableDecisions,
      createdAt: new Date().toISOString(),
    };
    this.#rememberSession(input.session_id);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.broker.cancel(requestId, "Claude approval timed out");
    }, this.#timeoutMs);
    timer.unref?.();
    const onAbort = (): void => { this.broker.cancel(requestId, "Claude Hook client disconnected"); };
    signal?.addEventListener("abort", onAbort, { once: true });
    let decision: ApprovalDecision;
    try {
      decision = await this.broker.request(request);
    } catch (error) {
      // Unanswered within the Hook's own budget: hand the question back to the
      // desktop prompt instead of failing the tool call.
      if (timedOut) return CLAUDE_DESKTOP_FALLBACK_OUTPUT;
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    return toClaudeHookOutput(toClaudePermissionResult(
      decision,
      request,
      input.tool_input,
      input.permission_suggestions,
    ));
  }

  projectOwnership(sessions: readonly SessionState[]): readonly SessionState[] {
    return sessions.map((session) => session.provider === "claude" && this.#managedSessionIds.has(session.sessionId)
      ? { ...session, ownership: "managed" as const }
      : session);
  }

  async respondApproval(command: Extract<WatchCommand, { readonly action: "approval.respond" }>): Promise<void> {
    if (!this.broker.resolve(command.requestId, command.decision)) {
      throw new Error("Claude approval is no longer pending");
    }
  }

  async interruptTurn(command: Extract<WatchCommand, { readonly action: "turn.interrupt" }>): Promise<void> {
    const pending = this.broker.list().find((request) => request.provider === "claude" &&
      request.requestId === command.turnId && request.hostId === command.target.hostId &&
      request.sessionId === command.target.sessionId);
    if (!pending || !this.broker.resolve(pending.requestId, "cancel")) {
      throw new Error("Claude permission prompt is no longer pending");
    }
  }
}
