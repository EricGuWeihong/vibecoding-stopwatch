const MAGIC = Buffer.from("VCP1", "ascii");
const VERSION = 1;
const HEADER_BYTES = 28;
const CRC_BYTES = 4;
export const MAX_PAIRING_PAYLOAD_BYTES = 8192;
export const MAX_PAIRING_ENDPOINT_BYTES = 48;

function crc32(input: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface PairingUsbFrame {
  kind: 1 | 2;
  sessionId: number;
  requestId: number;
  status: number;
  endpoint: string;
  payload: Buffer;
}

export function encodePairingUsbFrame(frame: PairingUsbFrame): Buffer {
  const endpoint = Buffer.from(frame.endpoint, "utf8");
  const payload = Buffer.from(frame.payload);
  if (![1, 2].includes(frame.kind)) throw new Error("invalid pairing frame kind");
  if (endpoint.byteLength < 1 || endpoint.byteLength > MAX_PAIRING_ENDPOINT_BYTES) throw new Error("invalid pairing endpoint length");
  if (payload.byteLength > MAX_PAIRING_PAYLOAD_BYTES) throw new Error("pairing payload exceeds limit");
  if (!Number.isInteger(frame.status) || frame.status < -0x80000000 || frame.status > 0x7fffffff) throw new Error("invalid pairing status");

  const output = Buffer.alloc(HEADER_BYTES + endpoint.byteLength + payload.byteLength + CRC_BYTES);
  MAGIC.copy(output, 0);
  output[4] = VERSION;
  output[5] = frame.kind;
  output.writeUInt16BE(endpoint.byteLength, 6);
  output.writeUInt32BE(frame.sessionId >>> 0, 8);
  output.writeUInt32BE(frame.requestId >>> 0, 12);
  output.writeUInt32BE(payload.byteLength, 16);
  output.writeInt32BE(frame.status, 20);
  output.writeUInt32BE(0, 24);
  endpoint.copy(output, HEADER_BYTES);
  payload.copy(output, HEADER_BYTES + endpoint.byteLength);
  output.writeUInt32BE(crc32(output.subarray(4, output.byteLength - CRC_BYTES)), output.byteLength - CRC_BYTES);
  return output;
}

export class PairingUsbFrameDecoder {
  #buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): PairingUsbFrame[] {
    if (chunk.byteLength === 0) return [];
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const frames: PairingUsbFrame[] = [];
    while (this.#buffer.byteLength >= MAGIC.byteLength) {
      const magicOffset = this.#buffer.indexOf(MAGIC);
      if (magicOffset < 0) {
        this.#buffer = this.#buffer.subarray(Math.max(0, this.#buffer.byteLength - (MAGIC.byteLength - 1)));
        break;
      }
      if (magicOffset > 0) this.#buffer = this.#buffer.subarray(magicOffset);
      if (this.#buffer.byteLength < HEADER_BYTES) break;
      if (this.#buffer[4] !== VERSION || ![1, 2].includes(this.#buffer[5])) {
        this.#buffer = this.#buffer.subarray(1);
        continue;
      }
      const endpointLength = this.#buffer.readUInt16BE(6);
      const payloadLength = this.#buffer.readUInt32BE(16);
      if (endpointLength < 1 || endpointLength > MAX_PAIRING_ENDPOINT_BYTES || payloadLength > MAX_PAIRING_PAYLOAD_BYTES) {
        this.#buffer = this.#buffer.subarray(1);
        continue;
      }
      const totalLength = HEADER_BYTES + endpointLength + payloadLength + CRC_BYTES;
      if (this.#buffer.byteLength < totalLength) break;
      const candidate = this.#buffer.subarray(0, totalLength);
      const expectedCrc = candidate.readUInt32BE(totalLength - CRC_BYTES);
      const actualCrc = crc32(candidate.subarray(4, totalLength - CRC_BYTES));
      if (expectedCrc !== actualCrc) {
        this.#buffer = this.#buffer.subarray(1);
        continue;
      }
      const endpoint = candidate.subarray(HEADER_BYTES, HEADER_BYTES + endpointLength).toString("utf8");
      if (!/^[a-z][a-z0-9-]{0,47}$/.test(endpoint)) {
        this.#buffer = this.#buffer.subarray(totalLength);
        continue;
      }
      frames.push({
        kind: candidate[5] as 1 | 2,
        sessionId: candidate.readUInt32BE(8),
        requestId: candidate.readUInt32BE(12),
        status: candidate.readInt32BE(20),
        endpoint,
        payload: Buffer.from(candidate.subarray(HEADER_BYTES + endpointLength, totalLength - CRC_BYTES)),
      });
      this.#buffer = this.#buffer.subarray(totalLength);
    }
    return frames;
  }
}
