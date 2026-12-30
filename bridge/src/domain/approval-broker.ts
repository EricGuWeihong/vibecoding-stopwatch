import { requireAvailableDecision, type ApprovalDecision, type ApprovalRequest } from "./approval.ts";

interface PendingApproval {
  readonly request: ApprovalRequest;
  readonly resolve: (decision: ApprovalDecision) => void;
  readonly reject: (error: Error) => void;
}

export class ApprovalBroker {
  readonly #maxPending: number;
  readonly #pending = new Map<string, PendingApproval>();

  constructor(maxPending = 16) {
    if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 64) {
      throw new Error("Approval broker capacity must be between 1 and 64");
    }
    this.#maxPending = maxPending;
  }

  get current(): ApprovalRequest | null {
    return this.#pending.values().next().value?.request ?? null;
  }

  list(): readonly ApprovalRequest[] {
    return [...this.#pending.values()].map((entry) => entry.request);
  }

  request(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (this.#pending.has(request.requestId)) {
      return Promise.reject(new Error(`Duplicate approval request ${request.requestId}`));
    }
    if (this.#pending.size >= this.#maxPending) {
      return Promise.reject(new Error("Approval queue is full"));
    }
    return new Promise<ApprovalDecision>((resolve, reject) => {
      this.#pending.set(request.requestId, { request, resolve, reject });
    });
  }

  resolve(requestId: string, decision: ApprovalDecision): boolean {
    const pending = this.#pending.get(requestId);
    if (!pending) return false;
    requireAvailableDecision(pending.request, decision);
    this.#pending.delete(requestId);
    pending.resolve(decision);
    return true;
  }

  cancel(requestId: string, reason = "Approval request was cancelled"): boolean {
    const pending = this.#pending.get(requestId);
    if (!pending) return false;
    this.#pending.delete(requestId);
    pending.reject(new Error(reason));
    return true;
  }

  close(): void {
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("Approval broker closed"));
    }
    this.#pending.clear();
  }
}
