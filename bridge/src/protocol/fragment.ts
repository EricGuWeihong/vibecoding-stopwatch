const HEADER_BYTES = 16;
const MAGIC = 0x5357;
const WIRE_VERSION = 1;
const FLAG_START = 1;
const FLAG_END = 2;

export interface FragmentHeader {
  readonly messageId: number;
  readonly offset: number;
  readonly totalLength: number;
  readonly start: boolean;
  readonly end: boolean;
}

export interface DecodedFragment {
  readonly header: FragmentHeader;
  readonly payload: Uint8Array;
}

export function fragmentMessage(
  messageId: number,
  payload: Uint8Array,
  maxFrameBytes: number,
): readonly Uint8Array[] {
  if (!Number.isInteger(messageId) || messageId < 0 || messageId > 0xffffffff) {
    throw new Error("messageId must be uint32");
  }
  if (maxFrameBytes <= HEADER_BYTES) throw new Error("maxFrameBytes is too small for the fragment header");
  const chunkBytes = maxFrameBytes - HEADER_BYTES;
  const fragmentCount = Math.max(1, Math.ceil(payload.byteLength / chunkBytes));
  const frames: Uint8Array[] = [];
  for (let index = 0; index < fragmentCount; index += 1) {
    const offset = index * chunkBytes;
    const chunk = payload.subarray(offset, Math.min(offset + chunkBytes, payload.byteLength));
    const frame = new Uint8Array(HEADER_BYTES + chunk.byteLength);
    const view = new DataView(frame.buffer);
    view.setUint16(0, MAGIC);
    view.setUint8(2, WIRE_VERSION);
    view.setUint8(3, (index === 0 ? FLAG_START : 0) | (index === fragmentCount - 1 ? FLAG_END : 0));
    view.setUint32(4, messageId);
    view.setUint32(8, offset);
    view.setUint32(12, payload.byteLength);
    frame.set(chunk, HEADER_BYTES);
    frames.push(frame);
  }
  return frames;
}

export function decodeFragment(frame: Uint8Array): DecodedFragment {
  if (frame.byteLength < HEADER_BYTES) throw new Error("Fragment is shorter than its header");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (view.getUint16(0) !== MAGIC) throw new Error("Invalid fragment magic");
  if (view.getUint8(2) !== WIRE_VERSION) throw new Error("Unsupported fragment version");
  const flags = view.getUint8(3);
  const offset = view.getUint32(8);
  const totalLength = view.getUint32(12);
  const payload = frame.subarray(HEADER_BYTES);
  if (offset + payload.byteLength > totalLength) throw new Error("Fragment exceeds declared message length");
  return {
    header: {
      messageId: view.getUint32(4),
      offset,
      totalLength,
      start: (flags & FLAG_START) !== 0,
      end: (flags & FLAG_END) !== 0,
    },
    payload,
  };
}

interface PendingMessage {
  readonly totalLength: number;
  readonly chunks: Map<number, Uint8Array>;
  receivedBytes: number;
  startSeen: boolean;
  endSeen: boolean;
}

export class FragmentReassembler {
  readonly #pending = new Map<number, PendingMessage>();
  readonly maxMessageBytes: number;
  readonly maxPendingMessages: number;
  readonly maxPendingBytes: number;
  #pendingBytes = 0;

  constructor(maxMessageBytes = 64 * 1024, maxPendingMessages = 2,
              maxPendingBytes = maxMessageBytes * maxPendingMessages) {
    if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes <= 0 ||
        !Number.isSafeInteger(maxPendingMessages) || maxPendingMessages <= 0 ||
        !Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < maxMessageBytes) {
      throw new Error("Invalid fragment reassembly limits");
    }
    this.maxMessageBytes = maxMessageBytes;
    this.maxPendingMessages = maxPendingMessages;
    this.maxPendingBytes = maxPendingBytes;
  }

  push(frame: Uint8Array): Uint8Array | null {
    const decoded = decodeFragment(frame);
    const { messageId, offset, totalLength, start, end } = decoded.header;
    if (totalLength > this.maxMessageBytes) throw new Error("Fragmented message exceeds configured limit");
    let pending = this.#pending.get(messageId);
    if (!pending) {
      if (this.#pending.size >= this.maxPendingMessages) {
        throw new Error("Too many fragmented messages are pending");
      }
      pending = { totalLength, chunks: new Map(), receivedBytes: 0, startSeen: false, endSeen: false };
      this.#pending.set(messageId, pending);
    }
    if (pending.totalLength !== totalLength) {
      this.#delete(messageId);
      throw new Error("Fragment total length changed mid-message");
    }
    const existing = pending.chunks.get(offset);
    if (existing) {
      if (existing.byteLength !== decoded.payload.byteLength || !existing.every((byte, index) => byte === decoded.payload[index])) {
        this.#delete(messageId);
        throw new Error("Conflicting duplicate fragment");
      }
    } else {
      const copy = decoded.payload.slice();
      if (this.#pendingBytes + copy.byteLength > this.maxPendingBytes) {
        this.#delete(messageId);
        throw new Error("Fragment reassembly memory limit exceeded");
      }
      pending.chunks.set(offset, copy);
      pending.receivedBytes += copy.byteLength;
      this.#pendingBytes += copy.byteLength;
    }
    pending.startSeen ||= start;
    pending.endSeen ||= end;
    if (!pending.startSeen || !pending.endSeen || pending.receivedBytes !== totalLength) return null;

    const output = new Uint8Array(totalLength);
    let expectedOffset = 0;
    for (const [chunkOffset, chunk] of [...pending.chunks].sort((left, right) => left[0] - right[0])) {
      if (chunkOffset !== expectedOffset) return null;
      output.set(chunk, chunkOffset);
      expectedOffset += chunk.byteLength;
    }
    if (expectedOffset !== totalLength) return null;
    this.#delete(messageId);
    return output;
  }

  discard(messageId: number): boolean {
    return this.#delete(messageId);
  }

  clear(): void {
    this.#pending.clear();
    this.#pendingBytes = 0;
  }

  get pendingBytes(): number {
    return this.#pendingBytes;
  }

  #delete(messageId: number): boolean {
    const pending = this.#pending.get(messageId);
    if (!pending) return false;
    this.#pendingBytes -= pending.receivedBytes;
    this.#pending.delete(messageId);
    return true;
  }
}
