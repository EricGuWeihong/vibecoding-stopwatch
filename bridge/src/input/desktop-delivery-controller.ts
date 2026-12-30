import type { LastDelivery } from "./active-window-adapter.ts";
import type { WatchCommand } from "../protocol/watch-command.ts";

type ClearCommand = Extract<WatchCommand, { readonly action: "desktop.input.clear" }>;
type SubmitCommand = Extract<WatchCommand, { readonly action: "desktop.input.submit" }>;

export interface DesktopDeliveryInput {
  backspace(graphemes: number, expectedBundleId?: string): Promise<unknown>;
  submit(expectedBundleId?: string): Promise<unknown>;
}

export interface DesktopDeliveryControllerOptions {
  /** How long after a delivery Reset and Enter may still act on it. */
  readonly deliveryLifetimeMs?: number;
  readonly now?: () => number;
}

/**
 * How long a delivered draft stays armed for Reset and Enter from the Watch.
 *
 * The follow-up is pressed by a wearer who is looking at the text that just
 * arrived, so it comes seconds after the delivery - a long dictation read back
 * twice is still well under a minute. Two minutes leaves room for that and for
 * a slow link, and no more: past it the wearer has, in practice, turned to the
 * desktop, where the field may have been edited, scrolled away or replaced,
 * and Return is under their own hand. An Enter that could still fire then
 * would be pressing a key in a context nobody on the Watch is looking at -
 * which is also exactly what a withheld and late-delivered command would do.
 */
export const DEFAULT_DESKTOP_DELIVERY_LIFETIME_MS = 2 * 60_000;

function targetMatches(command: ClearCommand | SubmitCommand, delivery: LastDelivery): boolean {
  const target = delivery.target;
  if (!target) return false;
  const provider = target.provider === "window" ? target.sessionId : target.provider;
  const sessionId = target.provider === "window" ? target.sessionId : target.sessionId;
  return command.target.hostId === target.hostId && command.target.provider === provider &&
    command.target.sessionId === sessionId && command.target.leaseEpoch === target.leaseEpoch;
}

/**
 * Binds Reset and Enter to the prompt that was actually delivered.
 *
 * The previous runtime kept one untyped global delivery and, when it was absent,
 * cleared whichever field happened to have focus. That made a Claude action able
 * to mutate Codex. This controller fails closed unless the full Watch target is
 * the one recorded by the voice delivery.
 *
 * It also fails closed unless the command names that very dictation and arrives
 * while the delivery is recent. A follow-up can reach the Bridge late - held
 * back on the link after the Watch already reported it failed - and by then the
 * same application may hold the *next* dictation, with an identical target. The
 * voice session id tells the two drafts apart; the lifetime bounds how long any
 * draft can be acted on from the Watch at all. Each delivery is consumed by its
 * first follow-up, so a late duplicate finds nothing to act on.
 */
export class DesktopDeliveryController {
  readonly #input: DesktopDeliveryInput;
  readonly #lifetimeMs: number;
  readonly #now: () => number;
  #delivery: LastDelivery | null = null;
  #deliveredAtMs = 0;
  #revision = 0;

  constructor(input: DesktopDeliveryInput, options: DesktopDeliveryControllerOptions = {}) {
    this.#input = input;
    this.#lifetimeMs = options.deliveryLifetimeMs ?? DEFAULT_DESKTOP_DELIVERY_LIFETIME_MS;
    if (!Number.isSafeInteger(this.#lifetimeMs) || this.#lifetimeMs <= 0) {
      throw new Error("deliveryLifetimeMs must be a positive integer");
    }
    this.#now = options.now ?? (() => performance.now());
  }

  record(delivery: LastDelivery): void {
    this.#revision += 1;
    this.#delivery = delivery.target && delivery.voiceSessionId ? delivery : null;
    this.#deliveredAtMs = this.#now();
  }

  async clear(command: ClearCommand): Promise<unknown> {
    const { delivery, revision, deliveredAtMs } = this.#take(command);
    try {
      return await this.#input.backspace(delivery.graphemes, delivery.bundleId);
    } catch (error) {
      this.#restore(delivery, revision, deliveredAtMs);
      throw error;
    }
  }

  async submit(command: SubmitCommand): Promise<unknown> {
    const { delivery, revision, deliveredAtMs } = this.#take(command);
    try {
      return await this.#input.submit(delivery.bundleId);
    } catch (error) {
      this.#restore(delivery, revision, deliveredAtMs);
      throw error;
    }
  }

  /** A failed keystroke leaves the delivery usable, with its original age. */
  #restore(delivery: LastDelivery, revision: number, deliveredAtMs: number): void {
    if (!this.#delivery && this.#revision === revision) {
      this.#delivery = delivery;
      this.#deliveredAtMs = deliveredAtMs;
    }
  }

  #take(command: ClearCommand | SubmitCommand): {
    delivery: LastDelivery; revision: number; deliveredAtMs: number;
  } {
    const delivery = this.#delivery;
    if (!delivery) throw new Error("Desktop input has no matching delivered prompt");
    const deliveredAtMs = this.#deliveredAtMs;
    if (this.#now() - deliveredAtMs > this.#lifetimeMs) {
      this.#delivery = null;
      throw new Error("Desktop input delivery has expired");
    }
    if (!targetMatches(command, delivery)) {
      throw new Error("Desktop input command target does not match the delivered prompt");
    }
    if (command.voiceSessionId !== delivery.voiceSessionId) {
      throw new Error("Desktop input command does not name the delivered dictation");
    }
    this.#delivery = null;
    return { delivery, revision: this.#revision, deliveredAtMs };
  }
}
