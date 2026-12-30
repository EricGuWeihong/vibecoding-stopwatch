import type { WatchActiveWindow } from "../../../shared/watch-ui/snapshot.ts";
import { ActiveWindowInput } from "./active-window-input.ts";

/**
 * Keeps the focused window available to snapshot building without ever putting a
 * process spawn on that path.
 *
 * Snapshot latency has been the dominant source of Watch stalls in this project,
 * so reads are always synchronous and always answer from the last known value.
 * A refresh runs in the background when the value goes stale, and a slow or
 * failing helper degrades to the previous answer rather than delaying a snapshot.
 */
export class ActiveWindowWatcher {
  readonly #input: ActiveWindowInput;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #current: WatchActiveWindow | null = null;
  #sampledAt = 0;
  #inflight: Promise<void> | null = null;

  readonly #hostId: string;

  constructor(options: {
    readonly hostId: string;
    readonly input?: ActiveWindowInput;
    readonly ttlMs?: number;
    readonly now?: () => number;
  }) {
    this.#hostId = options.hostId;
    this.#input = options.input ?? new ActiveWindowInput();
    this.#ttlMs = options.ttlMs ?? 1_500;
    this.#now = options.now ?? Date.now;
  }

  /** Never blocks, never throws: an unknown window is reported as null. */
  current(): WatchActiveWindow | null {
    if (this.#now() - this.#sampledAt >= this.#ttlMs) void this.refresh();
    return this.#current;
  }

  /**
   * Concurrent callers share one spawn *and* one completion: returning early
   * while another refresh is still in flight would make `await refresh()` a lie,
   * leaving a caller reading a value that has not been sampled yet.
   */
  async refresh(): Promise<void> {
    this.#inflight ??= this.#sample().finally(() => { this.#inflight = null; });
    await this.#inflight;
  }

  async #sample(): Promise<void> {
    try {
      const target = await this.#input.frontmost();
      this.#current = { app: target.app, bundleId: target.bundleId, hostId: this.#hostId };
    } catch {
      // A helper that is missing, denied or slow must not blank the last known
      // window: the Watch showing a slightly stale name is better than it
      // showing nothing, and the paste itself re-checks focus at delivery.
    } finally {
      this.#sampledAt = this.#now();
    }
  }
}
