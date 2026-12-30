/**
 * Reassembles length-prefixed Opus packets from the Watch's transfer windows.
 *
 * The device emits `[u16 length][packet]` back to back and cuts the stream at
 * fixed window sizes, so a packet can straddle two chunks. Packet boundaries
 * have to survive intact: the Ogg container wraps one packet per lacing entry,
 * and a page built from a fragment is rejected by the ASR service.
 */

/** libopus never exceeds this for a single frame at our encoder settings. */
const MAX_PACKET_BYTES = 1000;

export class OpusPacketFramer {
  #pending = new Uint8Array(0);

  get pendingBytes(): number { return this.#pending.byteLength; }

  push(bytes: Uint8Array): Uint8Array[] {
    const buffer = this.#pending.byteLength === 0 ? bytes : concat(this.#pending, bytes);
    const packets: Uint8Array[] = [];
    let offset = 0;
    while (offset + 2 <= buffer.byteLength) {
      const length = buffer[offset]! | (buffer[offset + 1]! << 8);
      if (length === 0 || length > MAX_PACKET_BYTES) {
        // Buffering on would stall forever waiting for bytes that never come.
        throw new Error(`Invalid Opus packet length ${length}`);
      }
      if (offset + 2 + length > buffer.byteLength) break;
      packets.push(buffer.slice(offset + 2, offset + 2 + length));
      offset += 2 + length;
    }
    this.#pending = offset === buffer.byteLength ? new Uint8Array(0) : buffer.slice(offset);
    return packets;
  }
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
}
