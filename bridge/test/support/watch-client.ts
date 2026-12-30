import { randomBytes } from "node:crypto";

import {
  createBridgeEnvelope,
  decodeBridgeEnvelope,
  encodeBridgeEnvelope,
  type BridgeEnvelope,
  type BridgeMessageType,
} from "../../src/protocol/bridge-envelope.ts";
import type { WatchExchangeService } from "../../src/service/watch-exchange-service.ts";

export interface TestWatchClientOptions {
  readonly authKey: Uint8Array;
  readonly sessionId: string;
  readonly leaseEpoch?: number;
  /** Envelope timestamp; tests pin it to the service clock. */
  readonly timestamp: string | (() => string);
  readonly transportKind?: "wifi" | "ble";
}

/** What the Bridge answers to `request` when it has no session for it. */
export function sessionRequiredFor(request: Uint8Array): { code: string; request: string } {
  const { authTag } = JSON.parse(Buffer.from(request).toString("utf8")) as { authTag: string };
  return { code: "session_required", request: authTag };
}

/**
 * The Watch half of the envelope protocol, as small as the tests need it: it
 * opens a session with `hello`, then signs every later request for the session
 * nonce the Bridge returned and numbers them like the firmware does.
 */
export class TestWatchClient {
  #service: WatchExchangeService;
  readonly #options: TestWatchClientOptions;
  #sequence = 0;
  sessionNonce: string | undefined;

  constructor(service: WatchExchangeService, options: TestWatchClientOptions) {
    this.#service = service;
    this.#options = options;
  }

  get leaseEpoch(): number { return this.#options.leaseEpoch ?? 4; }

  /** Keep the Watch state and talk to another Bridge process (a restart). */
  attach(service: WatchExchangeService): void { this.#service = service; }
  get lastSequence(): number { return this.#sequence; }

  /** Signed request bytes for the next sequence, bound to the open session. */
  envelope(messageType: BridgeMessageType, payload: unknown, overrides: {
    readonly sequence?: number;
    readonly sessionNonce?: string | null;
    readonly timestamp?: string;
  } = {}): Uint8Array {
    const sequence = overrides.sequence ?? ++this.#sequence;
    const sessionNonce = overrides.sessionNonce === null ? undefined
      : overrides.sessionNonce ?? (messageType === "hello" ? undefined : this.sessionNonce);
    const timestamp = overrides.timestamp ??
      (typeof this.#options.timestamp === "string" ? this.#options.timestamp : this.#options.timestamp());
    return encodeBridgeEnvelope(createBridgeEnvelope({
      messageType,
      requestId: `request-${sequence}`,
      sessionId: this.#options.sessionId,
      ...(sessionNonce !== undefined ? { sessionNonce } : {}),
      sequence,
      leaseEpoch: this.leaseEpoch,
      timestamp,
      payload,
    }, this.#options.authKey));
  }

  async exchange(bytes: Uint8Array): Promise<BridgeEnvelope> {
    return decodeBridgeEnvelope(
      await this.#service.exchange(bytes, this.#options.transportKind ?? "wifi"), this.#options.authKey);
  }

  async hello(payload: Record<string, unknown> = {}): Promise<BridgeEnvelope> {
    const watchNonce = randomBytes(16).toString("base64url");
    const ack = await this.exchange(this.envelope("hello", { ...payload, watchNonce }));
    const body = ack.payload as { readonly watchNonce?: unknown; readonly sessionNonce?: unknown };
    if (ack.messageType !== "hello.ack" || body.watchNonce !== watchNonce || typeof body.sessionNonce !== "string") {
      throw new Error("Bridge did not acknowledge the test hello");
    }
    this.sessionNonce = body.sessionNonce;
    return ack;
  }

  async send(messageType: BridgeMessageType, payload: unknown): Promise<BridgeEnvelope> {
    if (this.sessionNonce === undefined) await this.hello();
    return this.exchange(this.envelope(messageType, payload));
  }
}
