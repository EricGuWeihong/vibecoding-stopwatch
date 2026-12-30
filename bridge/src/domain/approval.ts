import type { ProviderId } from "./session.ts";

export type ApprovalKind =
  | "command_execution"
  | "file_change"
  | "network_access"
  | "permission_grant"
  | "tool_use";

export type ApprovalDecision =
  | "approve_once"
  | "approve_for_session"
  | "reject"
  | "cancel";

export type ApprovalRisk = "unknown" | "standard" | "elevated" | "critical";

export interface ApprovalRequest {
  readonly requestId: string;
  readonly provider: ProviderId;
  readonly hostId: string;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly itemId: string;
  readonly kind: ApprovalKind;
  readonly title: string;
  readonly detail: string;
  readonly risk: ApprovalRisk;
  readonly availableDecisions: readonly ApprovalDecision[];
  readonly createdAt: string;
}

export interface SessionApprovalGrant {
  readonly provider: ProviderId;
  readonly hostId: string;
  readonly sessionId: string;
  readonly leaseEpoch: number;
  readonly grantedAt: string;
  readonly expiresAt: string;
}

function keyOf(provider: ProviderId, hostId: string, sessionId: string): string {
  return `${provider}:${hostId}:${sessionId}`;
}

export class SessionApprovalPolicy {
  readonly #grants = new Map<string, SessionApprovalGrant>();

  grant(grant: SessionApprovalGrant): void {
    if (Date.parse(grant.expiresAt) <= Date.parse(grant.grantedAt)) {
      throw new Error("Session approval expiry must be after grant time");
    }
    this.#grants.set(keyOf(grant.provider, grant.hostId, grant.sessionId), grant);
  }

  revoke(provider: ProviderId, hostId: string, sessionId: string): boolean {
    return this.#grants.delete(keyOf(provider, hostId, sessionId));
  }

  allows(request: ApprovalRequest, leaseEpoch: number, now: Date): boolean {
    const grant = this.#grants.get(keyOf(request.provider, request.hostId, request.sessionId));
    if (!grant) return false;
    if (grant.leaseEpoch !== leaseEpoch || Date.parse(grant.expiresAt) <= now.getTime()) {
      this.#grants.delete(keyOf(request.provider, request.hostId, request.sessionId));
      return false;
    }
    return request.availableDecisions.includes("approve_once");
  }
}

export function requireAvailableDecision(
  request: ApprovalRequest,
  decision: ApprovalDecision,
): void {
  if (!request.availableDecisions.includes(decision)) {
    throw new Error(`Approval decision ${decision} is not available for ${request.requestId}`);
  }
}
