import {
  requireAvailableDecision,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalRequest,
} from "../../domain/approval.ts";
import { encodeApprovalOperation, fitsWatchApprovalDetail } from "../../domain/approval-detail.ts";
import { toCodexDecision } from "./app-server-approval.ts";
import type { CodexServerRequest, CodexServerRequestHandler } from "./app-server-client.ts";

// Older App Server builds did not advertise request-scoped choices. Preserve
// the one-shot/deny flow, but never invent a session-wide grant.
const CODEX_LEGACY_DECISIONS = ["approve_once", "reject", "cancel"] as const;

export type ApprovalDecisionHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

function requiredString(params: Readonly<Record<string, unknown>>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || value.length === 0) throw new Error(`Missing Codex field: ${name}`);
  return value;
}

function requestKind(method: string, params: Readonly<Record<string, unknown>>): ApprovalKind {
  if (method === "item/commandExecution/requestApproval") {
    return typeof params.networkApprovalContext === "object" && params.networkApprovalContext !== null
      ? "network_access"
      : "command_execution";
  }
  if (method === "item/fileChange/requestApproval") return "file_change";
  throw new Error(`Unsupported Codex server request: ${method}`);
}

function availableDecisions(params: Readonly<Record<string, unknown>>): readonly ApprovalDecision[] {
  if (params.availableDecisions === undefined) return CODEX_LEGACY_DECISIONS;
  if (!Array.isArray(params.availableDecisions)) throw new Error("Invalid Codex availableDecisions");
  const mapping: Readonly<Record<string, ApprovalDecision>> = {
    accept: "approve_once",
    acceptForSession: "approve_for_session",
    decline: "reject",
    cancel: "cancel",
  };
  const decisions: ApprovalDecision[] = [];
  for (const candidate of params.availableDecisions) {
    if (typeof candidate !== "string") continue;
    const decision = mapping[candidate];
    if (decision && !decisions.includes(decision)) decisions.push(decision);
  }
  if (decisions.length === 0) throw new Error("Codex supplied no supported approval decisions");
  return decisions;
}

function networkDetail(params: Readonly<Record<string, unknown>>): string | null {
  const value = params.networkApprovalContext;
  if (typeof value !== "object" || value === null) return null;
  const context = value as Readonly<Record<string, unknown>>;
  if (typeof context.host !== "string" || context.host.length === 0 || context.host.length > 253 ||
      typeof context.protocol !== "string" || context.protocol.length === 0 || context.protocol.length > 16) {
    return "Codex requested managed network access";
  }
  const port = Number.isInteger(context.port) && Number(context.port) > 0 && Number(context.port) <= 65535
    ? `:${String(context.port)}`
    : "";
  return `${context.protocol}://${context.host}${port}`;
}

const FILE_CHANGE_DETAIL = "Codex file change; the changed files are not available to the Watch";

/**
 * The text a wearer approves, or `null` when it cannot be shown whole.
 *
 * `reason` is written by the model about its own request, so it never stands in
 * for the operation: a command approval shows the literal command and working
 * directory, and the reason only follows as a note when there is room. A
 * command that does not fit the Watch field is not shortened to fit.
 */
function approvalDetail(kind: ApprovalKind, params: Readonly<Record<string, unknown>>): string | null {
  const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : null;
  if (kind === "network_access") {
    const network = networkDetail(params)!;
    return fitsWatchApprovalDetail(network) ? network : null;
  }
  if (kind === "command_execution") {
    if (typeof params.command !== "string" || params.command.trim().length === 0) return null;
    const operation = { cwd: typeof params.cwd === "string" ? params.cwd : null, command: params.command };
    const required = encodeApprovalOperation(operation);
    if (!fitsWatchApprovalDetail(required)) return null;
    const annotated = reason ? encodeApprovalOperation({ ...operation, note: reason }) : required;
    return fitsWatchApprovalDetail(annotated) ? annotated : required;
  }
  const annotated = reason ? encodeApprovalOperation({ change: FILE_CHANGE_DETAIL, note: reason }) : FILE_CHANGE_DETAIL;
  return fitsWatchApprovalDetail(annotated) ? annotated : FILE_CHANGE_DETAIL;
}

function toApprovalRequest(
  hostId: string,
  request: CodexServerRequest,
  now: () => Date,
): ApprovalRequest | null {
  const kind = requestKind(request.method, request.params);
  const params = request.params;
  const detail = approvalDetail(kind, params);
  if (detail === null) return null;
  return {
    requestId: `codex:${String(request.id)}`,
    provider: "codex",
    hostId,
    sessionId: requiredString(params, "threadId"),
    turnId: requiredString(params, "turnId"),
    itemId: requiredString(params, "itemId"),
    kind,
    title: kind === "network_access" ? "Codex network approval"
      : kind === "command_execution" ? "Codex command approval"
      : "Codex file change approval",
    detail,
    risk: "unknown",
    availableDecisions: availableDecisions(params),
    createdAt: now().toISOString(),
  };
}

export function createCodexApprovalRouter(
  hostId: string,
  decide: ApprovalDecisionHandler,
  now: () => Date = () => new Date(),
  onNotOffered: (method: string) => void = () => undefined,
): CodexServerRequestHandler {
  return async (serverRequest) => {
    const approval = toApprovalRequest(hostId, serverRequest, now);
    if (approval === null) {
      // A Bridge-managed thread has no desktop prompt to fall back to, so an
      // operation that cannot be reviewed whole is declined, never approved
      // from a partial view.
      onNotOffered(serverRequest.method);
      return { decision: toCodexDecision("reject") };
    }
    const decision = await decide(approval);
    requireAvailableDecision(approval, decision);
    return { decision: toCodexDecision(decision) };
  };
}
