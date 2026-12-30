const MAX_VARINT_BYTES = 10;

export interface ProtobufField {
  fieldNumber: number;
  wireType: 0 | 2;
  value: bigint | Buffer;
}

function assertFieldNumber(fieldNumber: number): void {
  if (!Number.isInteger(fieldNumber) || fieldNumber < 1 || fieldNumber > 0x1fffffff) {
    throw new Error("invalid protobuf field number");
  }
}

export function encodeVarint(value: bigint | number): Buffer {
  let remaining = typeof value === "number" ? BigInt(value) : value;
  if (remaining < 0n || remaining > 0xffffffffffffffffn) {
    throw new Error("protobuf varint is out of range");
  }
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return Buffer.from(bytes);
}

export function encodeUintField(fieldNumber: number, value: bigint | number): Buffer {
  assertFieldNumber(fieldNumber);
  return Buffer.concat([encodeVarint(BigInt(fieldNumber << 3)), encodeVarint(value)]);
}

export function encodeBytesField(fieldNumber: number, value: Uint8Array): Buffer {
  assertFieldNumber(fieldNumber);
  const bytes = Buffer.from(value);
  return Buffer.concat([
    encodeVarint(BigInt((fieldNumber << 3) | 2)),
    encodeVarint(bytes.byteLength),
    bytes,
  ]);
}

export function decodeFields(input: Uint8Array, maxBytes = 8192): ProtobufField[] {
  const data = Buffer.from(input);
  if (data.byteLength > maxBytes) throw new Error("protobuf message exceeds limit");
  const fields: ProtobufField[] = [];
  let offset = 0;

  const readVarint = (): bigint => {
    let value = 0n;
    for (let index = 0; index < MAX_VARINT_BYTES; index += 1) {
      if (offset >= data.byteLength) throw new Error("truncated protobuf varint");
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << BigInt(index * 7);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("protobuf varint exceeds 64 bits");
  };

  while (offset < data.byteLength) {
    const tag = readVarint();
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    assertFieldNumber(fieldNumber);
    if (wireType === 0) {
      fields.push({ fieldNumber, wireType: 0, value: readVarint() });
      continue;
    }
    if (wireType === 2) {
      const length = Number(readVarint());
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.byteLength) {
        throw new Error("truncated protobuf bytes field");
      }
      fields.push({ fieldNumber, wireType: 2, value: data.subarray(offset, offset + length) });
      offset += length;
      continue;
    }
    throw new Error(`unsupported protobuf wire type ${wireType}`);
  }
  return fields;
}

export function requireUint(fields: ProtobufField[], fieldNumber: number, defaultValue?: bigint): bigint {
  const matches = fields.filter((field) => field.fieldNumber === fieldNumber);
  if (matches.length === 0 && defaultValue !== undefined) return defaultValue;
  if (matches.length !== 1 || matches[0].wireType !== 0) {
    throw new Error(`missing or duplicate protobuf uint field ${fieldNumber}`);
  }
  return matches[0].value as bigint;
}

export function requireBytes(fields: ProtobufField[], fieldNumber: number): Buffer {
  const matches = fields.filter((field) => field.fieldNumber === fieldNumber);
  if (matches.length !== 1 || matches[0].wireType !== 2) {
    throw new Error(`missing or duplicate protobuf bytes field ${fieldNumber}`);
  }
  return Buffer.from(matches[0].value as Buffer);
}
