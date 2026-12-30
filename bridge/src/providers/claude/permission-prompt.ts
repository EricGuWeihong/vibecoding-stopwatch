import type { ApprovalDecision, ApprovalRequest } from "../../domain/approval.ts";

export type ClaudePermissionPromptResult =
  | {
      readonly behavior: "allow";
      readonly updatedInput: Readonly<Record<string, unknown>>;
      readonly updatedPermissions?: readonly ClaudePermissionUpdate[];
    }
  | { readonly behavior: "deny"; readonly message: string; readonly interrupt: boolean };

export interface ClaudePermissionRule {
  readonly toolName: string;
  readonly ruleContent?: string;
}

export interface ClaudePermissionUpdate {
  readonly type: "addRules";
  readonly rules: readonly ClaudePermissionRule[];
  readonly behavior: "allow";
  readonly destination: "session";
}

export interface ClaudePermissionRequestInput {
  readonly session_id: string;
  readonly cwd: string;
  readonly hook_event_name: "PermissionRequest";
  readonly tool_name: string;
  readonly tool_input: Readonly<Record<string, unknown>>;
  readonly permission_suggestions?: readonly Readonly<Record<string, unknown>>[];
}

function exactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

function exactScopeValues(input: ClaudePermissionRequestInput): ReadonlySet<string> {
  const values = new Set<string>();
  for (const key of ["command", "file_path", "path", "url"]) {
    const value = input.tool_input[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00\r\n]/u.test(value)) {
      values.add(value);
    }
  }
  return values;
}

export function toSessionPermissionUpdates(
  input: ClaudePermissionRequestInput,
  suggestions: readonly Readonly<Record<string, unknown>>[] | undefined,
): readonly ClaudePermissionUpdate[] {
  const updates: ClaudePermissionUpdate[] = [];
  const scopes = exactScopeValues(input);
  for (const suggestion of suggestions ?? []) {
    if (!exactKeys(suggestion, ["type", "rules", "behavior", "destination"]) ||
        suggestion.type !== "addRules" || suggestion.behavior !== "allow" ||
        typeof suggestion.destination !== "string" || !Array.isArray(suggestion.rules) ||
        suggestion.rules.length !== 1) {
      continue;
    }
    const candidate = suggestion.rules[0];
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
    const rule = candidate as Readonly<Record<string, unknown>>;
    if (!exactKeys(rule, ["toolName", "ruleContent"]) || rule.toolName !== input.tool_name ||
        typeof rule.ruleContent !== "string" || !scopes.has(rule.ruleContent)) continue;
    updates.push({ type: "addRules", rules: [{ toolName: input.tool_name, ruleContent: rule.ruleContent }],
      behavior: "allow", destination: "session" });
  }
  return updates;
}

export function toClaudePermissionResult(
  decision: ApprovalDecision,
  request: ApprovalRequest,
  originalInput: Readonly<Record<string, unknown>>,
  permissionSuggestions?: readonly Readonly<Record<string, unknown>>[],
): ClaudePermissionPromptResult {
  if (decision === "approve_once") {
    return { behavior: "allow", updatedInput: originalInput };
  }
  if (decision === "approve_for_session") {
    const input: ClaudePermissionRequestInput = {
      session_id: request.sessionId,
      cwd: "validated-by-provider",
      hook_event_name: "PermissionRequest",
      tool_name: request.itemId,
      tool_input: originalInput,
      permission_suggestions: permissionSuggestions,
    };
    const updates = toSessionPermissionUpdates(input, permissionSuggestions);
    if (updates.length === 0) {
      throw new Error(`Claude did not provide a safe session permission suggestion for ${request.requestId}`);
    }
    return { behavior: "allow", updatedInput: originalInput, updatedPermissions: updates };
  }
  return {
    behavior: "deny",
    message: decision === "reject" ? `Rejected from StopWatch: ${request.title}` : "Interrupted from StopWatch",
    interrupt: decision === "cancel",
  };
}

export function toClaudeHookOutput(result: ClaudePermissionPromptResult): Readonly<Record<string, unknown>> {
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: result,
    },
  };
}
