import type { ApprovalRequest } from "../../domain/approval.ts";
import type { ProviderCapabilities } from "../../domain/capabilities.ts";

export class MockProvider {
  readonly #pending = new Map<string, ApprovalRequest>();

  constructor(readonly capabilities: ProviderCapabilities) {}

  addApproval(request: ApprovalRequest): void {
    this.#pending.set(request.requestId, request);
  }

  pendingApprovals(): readonly ApprovalRequest[] {
    return [...this.#pending.values()];
  }

  resolveApproval(requestId: string): boolean {
    return this.#pending.delete(requestId);
  }
}

