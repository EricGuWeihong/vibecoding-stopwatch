/**
 * Bounds how fast one address can submit requests that fail authentication.
 *
 * Each source address has a bucket of tokens. A failed request spends one; a
 * request arriving at an empty bucket is refused before its body is read or any
 * key is touched. Tokens return at a steady rate, and a request that
 * authenticates refills the bucket, so a Watch that recovers is not held back
 * by its own earlier failures for longer than one refill interval.
 *
 * The limit is per address on purpose. It makes guessing a key or flooding the
 * log expensive for the address doing it, without letting that address lock
 * out a correctly paired Watch elsewhere on the network.
 */
export interface AuthFailureLimiterOptions {
  /** Failures an address may make in a burst. */
  readonly capacity?: number;
  /** Milliseconds for one spent token to return. */
  readonly refillIntervalMs?: number;
  /** Addresses remembered at once; the least recently seen is forgotten first. */
  readonly maxTrackedAddresses?: number;
  readonly now?: () => number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export function normaliseRemoteAddress(address: string | undefined): string {
  const value = (address ?? "").toLowerCase();
  // An IPv4 peer reaching a dual-stack listener is reported in mapped form.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(value);
  return mapped ? mapped[1]! : value.replace(/%.*$/u, "") || "unknown";
}

export class AuthFailureLimiter {
  readonly #capacity: number;
  readonly #refillIntervalMs: number;
  readonly #maxTracked: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(options: AuthFailureLimiterOptions = {}) {
    this.#capacity = options.capacity ?? 10;
    this.#refillIntervalMs = options.refillIntervalMs ?? 6_000;
    this.#maxTracked = options.maxTrackedAddresses ?? 1_024;
    this.#now = options.now ?? Date.now;
    if (!Number.isInteger(this.#capacity) || this.#capacity < 1 || this.#capacity > 1_000 ||
        !Number.isFinite(this.#refillIntervalMs) || this.#refillIntervalMs < 1 ||
        !Number.isInteger(this.#maxTracked) || this.#maxTracked < 1) {
      throw new Error("Invalid authentication failure limit");
    }
  }

  #bucket(address: string): Bucket | undefined {
    const bucket = this.#buckets.get(address);
    if (!bucket) return undefined;
    const now = this.#now();
    const returned = Math.floor((now - bucket.updatedAt) / this.#refillIntervalMs);
    if (returned > 0) {
      bucket.tokens = Math.min(this.#capacity, bucket.tokens + returned);
      bucket.updatedAt += returned * this.#refillIntervalMs;
    }
    if (bucket.tokens >= this.#capacity) {
      // Fully recovered: nothing left to remember about this address.
      this.#buckets.delete(address);
      return undefined;
    }
    return bucket;
  }

  /** True when this address has used up its failures and must wait. */
  blocked(remoteAddress: string | undefined): boolean {
    const bucket = this.#bucket(normaliseRemoteAddress(remoteAddress));
    return bucket !== undefined && bucket.tokens <= 0;
  }

  /** Seconds until the address may try again; for a `Retry-After` header. */
  retryAfterSeconds(remoteAddress: string | undefined): number {
    const bucket = this.#bucket(normaliseRemoteAddress(remoteAddress));
    if (!bucket || bucket.tokens > 0) return 0;
    return Math.max(1, Math.ceil((bucket.updatedAt + this.#refillIntervalMs - this.#now()) / 1_000));
  }

  recordFailure(remoteAddress: string | undefined): void {
    const address = normaliseRemoteAddress(remoteAddress);
    const existing = this.#bucket(address);
    if (existing) {
      existing.tokens = Math.max(0, existing.tokens - 1);
      // Re-inserted so the map's order stays "least recently failing first".
      this.#buckets.delete(address);
      this.#buckets.set(address, existing);
      return;
    }
    while (this.#buckets.size >= this.#maxTracked) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest === undefined) break;
      this.#buckets.delete(oldest);
    }
    this.#buckets.set(address, { tokens: this.#capacity - 1, updatedAt: this.#now() });
  }

  recordSuccess(remoteAddress: string | undefined): void {
    this.#buckets.delete(normaliseRemoteAddress(remoteAddress));
  }

  get trackedAddresses(): number { return this.#buckets.size; }
}
