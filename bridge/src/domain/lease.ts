import type { ProviderId } from "./session.ts";

export interface ControllerLease {
  readonly hostId: string;
  readonly provider: ProviderId;
  readonly sessionId: string;
  readonly holderId: string;
  readonly epoch: number;
  readonly expiresAt: string;
}

export class LeaseRegistry {
  readonly #leases = new Map<string, ControllerLease>();
  readonly #epochs = new Map<string, number>();

  #key(hostId: string, provider: string, sessionId: string): string {
    return `${hostId}:${provider}:${sessionId}`;
  }

  acquire(
    hostId: string,
    provider: ProviderId,
    sessionId: string,
    holderId: string,
    expiresAt: string,
  ): ControllerLease {
    const key = this.#key(hostId, provider, sessionId);
    const epoch = (this.#epochs.get(key) ?? 0) + 1;
    const lease = { hostId, provider, sessionId, holderId, epoch, expiresAt } as const;
    this.#epochs.set(key, epoch);
    this.#leases.set(key, lease);
    return lease;
  }

  validate(lease: ControllerLease, now: Date): boolean {
    const current = this.#leases.get(this.#key(lease.hostId, lease.provider, lease.sessionId));
    return Boolean(
      current &&
        current.epoch === lease.epoch &&
        current.holderId === lease.holderId &&
        Date.parse(current.expiresAt) > now.getTime(),
    );
  }

  revoke(hostId: string, provider: ProviderId, sessionId: string): void {
    const key = this.#key(hostId, provider, sessionId);
    this.#epochs.set(key, (this.#epochs.get(key) ?? 0) + 1);
    this.#leases.delete(key);
  }
}

