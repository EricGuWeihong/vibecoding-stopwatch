import { execFileSync } from "node:child_process";
import type { ProviderCapabilities } from "../../domain/capabilities.ts";
import { resolveExecutable } from "../../runtime/windows-system-paths.ts";

/**
 * The Claude Code CLI to start. `VIBECODING_CLAUDE_EXECUTABLE` names it
 * outright; otherwise it is looked up on PATH. On Windows that lookup is done
 * here and yields an absolute path, so the current directory is never searched.
 */
export function resolveClaudeExecutable(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.VIBECODING_CLAUDE_EXECUTABLE?.trim() || resolveExecutable("claude", { environment });
}

export interface ClaudeCliProbe {
  readonly executable: string;
  readonly version: string | null;
  readonly permissionRequestHook: boolean;
  readonly sessionPermissionUpdates: boolean;
  readonly permissionPromptToolFlag: boolean;
  readonly channelPermissionRelayFlag: boolean;
}

interface SemanticVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function parseVersion(text: string): SemanticVersion | null {
  const match = /(?:^|\s)(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(text.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function atLeast(actual: SemanticVersion | null, required: SemanticVersion): boolean {
  if (!actual) return false;
  if (actual.major !== required.major) return actual.major > required.major;
  if (actual.minor !== required.minor) return actual.minor > required.minor;
  return actual.patch >= required.patch;
}

export function probeClaudeCliText(
  executable: string,
  versionOutput: string,
  helpOutput: string,
): ClaudeCliProbe {
  const parsed = parseVersion(versionOutput);
  return {
    executable,
    version: parsed ? `${parsed.major}.${parsed.minor}.${parsed.patch}` : null,
    // Official changelog: PermissionRequest arrived in 2.0.45; its permission
    // suggestions/session updates arrived in 2.0.54. Runtime flags still win
    // for features whose distribution can be policy- or build-dependent.
    permissionRequestHook: atLeast(parsed, { major: 2, minor: 0, patch: 45 }),
    sessionPermissionUpdates: atLeast(parsed, { major: 2, minor: 0, patch: 54 }),
    permissionPromptToolFlag: helpOutput.includes("--permission-prompt-tool"),
    channelPermissionRelayFlag: helpOutput.includes("--channels"),
  };
}

export function probeClaudeCli(executable = resolveClaudeExecutable()): ClaudeCliProbe {
  try {
    const versionOutput = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 5_000 });
    const helpOutput = execFileSync(executable, ["--help"], { encoding: "utf8", timeout: 5_000 });
    return probeClaudeCliText(executable, versionOutput, helpOutput);
  } catch {
    return {
      executable,
      version: null,
      permissionRequestHook: false,
      sessionPermissionUpdates: false,
      permissionPromptToolFlag: false,
      channelPermissionRelayFlag: false,
    };
  }
}

export function capabilitiesFromClaudeProbe(probe: ClaudeCliProbe): ProviderCapabilities {
  const approvalAvailable = probe.permissionRequestHook;
  return {
    provider: "claude",
    source: "cli",
    canObserve: probe.version !== null,
    canResume: probe.version !== null,
    canSendPrompt: probe.version !== null,
    canInterrupt: probe.version !== null,
    canRejectApproval: approvalAvailable,
    canApproveOnce: approvalAvailable,
    approveForSession: probe.sessionPermissionUpdates ? "bridge_policy" : "unsupported",
  };
}
