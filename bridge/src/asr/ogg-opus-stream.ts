/**
 * Minimal Ogg container for an Opus stream.
 *
 * Bailian accepts Opus only inside an Ogg container ("opus/speex：必须使用Ogg封装"),
 * while the Watch has neither the flash nor the cycles to carry libogg on top of
 * the encoder. Encapsulating here keeps the device to raw Opus packets and puts
 * the container work on the desktop, where it is a few hundred bytes of
 * bookkeeping.
 *
 * Only what a live capture needs is implemented: identification and comment
 * headers, one audio packet per page, and an end-of-stream marker.
 */

const OGG_MAGIC = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // "OggS"
/** Opus granule positions are always counted at 48 kHz, whatever the input rate. */
const OPUS_GRANULE_RATE = 48_000;
/** libopus reports 312 for a 20ms frame; the encoder is the authority. */
const DEFAULT_PRE_SKIP = 312;

export interface OggOpusStreamOptions {
  readonly serialNumber: number;
  readonly sampleRate: number;
  readonly channels: number;
  /** Encoder pre-skip in 48kHz samples; a wrong value misaligns playback. */
  readonly preSkip?: number;
  /** Packets batched per page. One packet per page measured 36% overhead. */
  readonly packetsPerPage?: number;
}

/**
 * The Ogg checksum is a 32-bit CRC with polynomial 0x04c11db7, no input or
 * output reflection and no final XOR. It is deliberately not the common CRC-32,
 * so a stock implementation produces pages every decoder rejects.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 0x8000_0000) !== 0 ? ((value << 1) ^ 0x04c1_1db7) : (value << 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function oggCrc(page: Uint8Array): number {
  let crc = 0;
  for (const byte of page) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  }
  return crc >>> 0;
}

export class OggOpusStream {
  readonly #serial: number;
  readonly #sampleRate: number;
  readonly #channels: number;
  readonly #preSkip: number;
  readonly #packetsPerPage: number;
  #sequence = 0;
  #granule = 0;
  #started = false;
  /** Packets held back so the final page can carry the EOS flag. */
  #buffered: { packet: Uint8Array; granule: number }[] = [];

  constructor(options: OggOpusStreamOptions) {
    if (!Number.isSafeInteger(options.serialNumber) || options.serialNumber < 0 ||
        options.serialNumber > 0xffff_ffff) {
      throw new Error("Ogg serial number must be a 32-bit unsigned integer");
    }
    if (!Number.isSafeInteger(options.sampleRate) || options.sampleRate <= 0) {
      throw new Error("Ogg Opus sample rate must be a positive integer");
    }
    if (options.channels !== 1 && options.channels !== 2) {
      throw new Error("Ogg Opus supports mono or stereo only");
    }
    this.#serial = options.serialNumber;
    this.#sampleRate = options.sampleRate;
    this.#channels = options.channels;
    this.#preSkip = options.preSkip ?? DEFAULT_PRE_SKIP;
    this.#packetsPerPage = options.packetsPerPage ?? 1;
    if (!Number.isSafeInteger(this.#preSkip) || this.#preSkip < 0 || this.#preSkip > 0xffff) {
      throw new Error("Ogg Opus pre-skip must fit in 16 bits");
    }
    if (!Number.isSafeInteger(this.#packetsPerPage) || this.#packetsPerPage < 1) {
      throw new Error("Ogg Opus packets per page must be a positive integer");
    }
  }

  /** Identification and comment headers; must precede any audio. */
  headers(): Uint8Array {
    if (this.#started) throw new Error("Ogg Opus headers were already emitted");
    this.#started = true;

    const id = new Uint8Array(19);
    id.set(new TextEncoder().encode("OpusHead"), 0);
    id[8] = 1; // version
    id[9] = this.#channels;
    id[10] = this.#preSkip & 0xff;
    id[11] = (this.#preSkip >> 8) & 0xff;
    writeU32LE(id, 12, this.#sampleRate);
    // Output gain 0 dB at 16..17, channel mapping family 0 at 18.

    const vendor = new TextEncoder().encode("VibeCoding");
    const comment = new Uint8Array(8 + 4 + vendor.byteLength + 4);
    comment.set(new TextEncoder().encode("OpusTags"), 0);
    writeU32LE(comment, 8, vendor.byteLength);
    comment.set(vendor, 12);
    writeU32LE(comment, 12 + vendor.byteLength, 0); // no user comments

    return concat([
      this.#page(id, 0x02, 0),
      this.#page(comment, 0x00, 0),
    ]);
  }

  /**
   * One Opus packet becomes one page. `frameDurationMs` advances the granule
   * position, which is what lets a decoder reconstruct timing.
   */
  push(packet: Uint8Array, frameDurationMs: number): Uint8Array {
    if (!this.#started) throw new Error("Ogg Opus headers must be emitted first");
    if (packet.byteLength === 0) throw new Error("Ogg Opus packet must not be empty");
    if (!Number.isFinite(frameDurationMs) || frameDurationMs <= 0) {
      throw new Error("Ogg Opus frame duration must be positive");
    }
    this.#granule += Math.round((frameDurationMs * OPUS_GRANULE_RATE) / 1000);
    this.#buffered.push({ packet, granule: this.#granule });
    // Always hold at least one packet back: EOS must ride a real audio page,
    // and in a live stream we only learn which page is last at finish().
    if (this.#buffered.length <= this.#packetsPerPage) return new Uint8Array(0);
    return this.#flush(this.#packetsPerPage, 0x00);
  }

  /**
   * Marks the stream complete. The flag rides the final audio page: a trailing
   * empty page is an "invalid zero byte packet" that decoders reject - Bailian
   * answered such a stream with FLOW:AUDIO_DECODE_ERROR.
   */
  finish(): Uint8Array {
    if (!this.#started) throw new Error("Ogg Opus headers must be emitted first");
    if (this.#buffered.length === 0) return new Uint8Array(0);
    return this.#flush(this.#buffered.length, 0x04);
  }

  #flush(count: number, flags: number): Uint8Array {
    const taken = this.#buffered.splice(0, count);
    const lacing: number[] = [];
    for (const entry of taken) {
      let remaining = entry.packet.byteLength;
      while (remaining >= 255) { lacing.push(255); remaining -= 255; }
      lacing.push(remaining);
    }
    // The page's granule position is that of its last completed packet.
    const granule = taken[taken.length - 1]!.granule;
    return this.#pageWithLacing(concat(taken.map((entry) => entry.packet)), lacing, flags, granule);
  }

  #page(body: Uint8Array, flags: number, granule: number): Uint8Array {
    const laced: number[] = [];
    let remaining = body.byteLength;
    while (remaining >= 255) { laced.push(255); remaining -= 255; }
    laced.push(remaining);
    return this.#pageWithLacing(body, laced, flags, granule);
  }

  #pageWithLacing(body: Uint8Array, laced: readonly number[], flags: number,
                  granule: number): Uint8Array {
    if (laced.length > 255) throw new Error("Ogg page exceeds 255 lacing values");

    const page = new Uint8Array(27 + laced.length + body.byteLength);
    page.set(OGG_MAGIC, 0);
    page[4] = 0; // stream structure version
    page[5] = flags;
    writeU64LE(page, 6, granule);
    writeU32LE(page, 14, this.#serial);
    writeU32LE(page, 18, this.#sequence);
    // Bytes 22..25 stay zero while the checksum is computed over the page.
    page[26] = laced.length;
    page.set(laced, 27);
    page.set(body, 27 + laced.length);
    writeU32LE(page, 22, oggCrc(page));

    this.#sequence += 1;
    return page;
  }
}

function writeU32LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function writeU64LE(target: Uint8Array, offset: number, value: number): void {
  writeU32LE(target, offset, value >>> 0);
  writeU32LE(target, offset + 4, Math.floor(value / 0x1_0000_0000));
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}
