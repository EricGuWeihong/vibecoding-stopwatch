export type TransportKind = "memory" | "wifi" | "ble";
export type TransportFrameHandler = (frame: Uint8Array) => void | Promise<void>;

export interface TransportSendOptions {
  /**
   * A frame whose loss is harmless (the BLE doorbell). A GATT error rejects the
   * send but does not by itself recycle the native link.
   */
  readonly bestEffort?: boolean;
}

export interface TransportAdapter {
  readonly kind: TransportKind;
  readonly maxFrameBytes: number;
  /** False while the link is still being established in the background; absent means usable. */
  readonly ready?: boolean;
  send(frame: Uint8Array, options?: TransportSendOptions): Promise<void>;
  onFrame(handler: TransportFrameHandler): () => void;
  /** Rebuilds a stale native link while retaining registered frame handlers. */
  requestReconnect?(reason: string): void;
  /**
   * Called whenever the link to the Watch went away (peripheral disconnected,
   * native helper failed or is being restarted). Returns an unsubscribe.
   */
  onLinkLost?(handler: () => void): () => void;
  close(): Promise<void>;
}

class InMemoryTransportAdapter implements TransportAdapter {
  readonly kind = "memory" as const;
  readonly maxFrameBytes: number;
  #peer: InMemoryTransportAdapter | null = null;
  #handlers = new Set<TransportFrameHandler>();
  #closed = false;

  constructor(maxFrameBytes: number) {
    this.maxFrameBytes = maxFrameBytes;
  }

  pairWith(peer: InMemoryTransportAdapter): void {
    this.#peer = peer;
  }

  async send(frame: Uint8Array): Promise<void> {
    if (this.#closed || !this.#peer || this.#peer.#closed) throw new Error("Transport is closed");
    if (frame.byteLength > this.maxFrameBytes) throw new Error("Frame exceeds transport limit");
    await this.#peer.deliver(frame.slice());
  }

  onFrame(handler: TransportFrameHandler): () => void {
    if (this.#closed) throw new Error("Transport is closed");
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#handlers.clear();
  }

  async deliver(frame: Uint8Array): Promise<void> {
    for (const handler of this.#handlers) await handler(frame);
  }
}

export function createInMemoryTransportPair(maxFrameBytes = 512): readonly [TransportAdapter, TransportAdapter] {
  const left = new InMemoryTransportAdapter(maxFrameBytes);
  const right = new InMemoryTransportAdapter(maxFrameBytes);
  left.pairWith(right);
  right.pairWith(left);
  return [left, right];
}
