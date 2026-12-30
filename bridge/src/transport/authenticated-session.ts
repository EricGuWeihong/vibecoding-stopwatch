import {
  createBridgeEnvelope,
  decodeBridgeEnvelope,
  encodeBridgeEnvelope,
  EnvelopeReplayGuard,
  type BridgeEnvelope,
  type BridgeMessageType,
} from "../protocol/bridge-envelope.ts";
import { FragmentReassembler, fragmentMessage } from "../protocol/fragment.ts";
import type { TransportAdapter } from "./transport-adapter.ts";

export interface AuthenticatedSessionOptions {
  readonly sessionId: string;
  readonly authKey: Uint8Array;
  readonly transport: TransportAdapter;
  readonly leaseEpoch?: number;
  readonly maxMessageBytes?: number;
  readonly now?: () => Date;
}

export type EnvelopeHandler = (envelope: BridgeEnvelope) => void | Promise<void>;

export class AuthenticatedWatchSession {
  readonly #sessionId: string;
  readonly #authKey: Uint8Array;
  readonly #transport: TransportAdapter;
  readonly #leaseEpoch: number;
  readonly #now: () => Date;
  readonly #reassembler: FragmentReassembler;
  readonly #replayGuard = new EnvelopeReplayGuard();
  readonly #handlers = new Set<EnvelopeHandler>();
  #nextSequence = 1;
  #nextMessageId = 1;
  #unsubscribe: (() => void) | null = null;

  constructor(options: AuthenticatedSessionOptions) {
    this.#sessionId = options.sessionId;
    this.#authKey = options.authKey.slice();
    this.#transport = options.transport;
    this.#leaseEpoch = options.leaseEpoch ?? 0;
    this.#now = options.now ?? (() => new Date());
    this.#reassembler = new FragmentReassembler(options.maxMessageBytes);
  }

  start(): void {
    if (this.#unsubscribe) return;
    this.#unsubscribe = this.#transport.onFrame(async (frame) => {
      const message = this.#reassembler.push(frame);
      if (!message) return;
      const envelope = decodeBridgeEnvelope(message, this.#authKey, this.#reassembler.maxMessageBytes);
      if (envelope.sessionId !== this.#sessionId) throw new Error("Bridge envelope session mismatch");
      if (!this.#replayGuard.accept(envelope)) throw new Error("Bridge envelope replay rejected");
      for (const handler of this.#handlers) await handler(envelope);
    });
  }

  onEnvelope(handler: EnvelopeHandler): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  async send(messageType: BridgeMessageType, requestId: string, payload: unknown): Promise<BridgeEnvelope> {
    const envelope = createBridgeEnvelope({
      messageType,
      requestId,
      sessionId: this.#sessionId,
      sequence: this.#nextSequence++,
      leaseEpoch: this.#leaseEpoch,
      timestamp: this.#now().toISOString(),
      payload,
    }, this.#authKey);
    const bytes = encodeBridgeEnvelope(envelope);
    const frames = fragmentMessage(this.#nextMessageId++, bytes, this.#transport.maxFrameBytes);
    for (const frame of frames) await this.#transport.send(frame);
    return envelope;
  }

  async close(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#handlers.clear();
    await this.#transport.close();
  }
}
