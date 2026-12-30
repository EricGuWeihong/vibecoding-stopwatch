import type { ProviderId } from "./session.ts";

export type SessionApprovalSupport = "native" | "bridge_policy" | "unsupported" | "unverified";

export interface ProviderCapabilities {
  readonly provider: ProviderId;
  readonly source: "app_server" | "cli" | "mock";
  readonly canObserve: boolean;
  readonly canResume: boolean;
  readonly canSendPrompt: boolean;
  readonly canInterrupt: boolean;
  readonly canRejectApproval: boolean;
  readonly canApproveOnce: boolean;
  readonly approveForSession: SessionApprovalSupport;
}

export const CODEX_APP_SERVER_CAPABILITIES: ProviderCapabilities = {
  provider: "codex",
  source: "app_server",
  canObserve: true,
  canResume: true,
  canSendPrompt: true,
  canInterrupt: true,
  canRejectApproval: true,
  canApproveOnce: true,
  approveForSession: "native",
};

export const CLAUDE_CLI_CAPABILITIES: ProviderCapabilities = {
  provider: "claude",
  source: "cli",
  canObserve: true,
  canResume: true,
  canSendPrompt: true,
  canInterrupt: true,
  canRejectApproval: true,
  canApproveOnce: true,
  approveForSession: "unverified",
};
