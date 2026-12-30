import {
  X509Certificate,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";

function derLength(length: number): Buffer {
  if (!Number.isInteger(length) || length < 0) throw new Error("invalid DER length");
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, content: Uint8Array): Buffer {
  const bytes = Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(bytes.byteLength), bytes]);
}

function sequence(...values: Uint8Array[]): Buffer {
  return der(0x30, Buffer.concat(values.map(Buffer.from)));
}

function set(...values: Uint8Array[]): Buffer {
  return der(0x31, Buffer.concat(values.map(Buffer.from)));
}

function integer(value: Uint8Array | number): Buffer {
  let bytes = typeof value === "number"
    ? Buffer.from(value === 0 ? [0] : [value])
    : Buffer.from(value);
  while (bytes.byteLength > 1 && bytes[0] === 0 && (bytes[1] & 0x80) === 0) bytes = bytes.subarray(1);
  if ((bytes[0] & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return der(0x02, bytes);
}

function oid(value: string): Buffer {
  const arcs = value.split(".").map(Number);
  if (arcs.length < 2 || arcs.some((arc) => !Number.isSafeInteger(arc) || arc < 0) || arcs[0] > 2 ||
      (arcs[0] < 2 && arcs[1] > 39)) throw new Error("invalid OID");
  const output: number[] = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const encoded = [arc & 0x7f];
    let remaining = Math.floor(arc / 128);
    while (remaining > 0) {
      encoded.unshift((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 128);
    }
    output.push(...encoded);
  }
  return der(0x06, Buffer.from(output));
}

function utf8(value: string): Buffer {
  return der(0x0c, Buffer.from(value, "utf8"));
}

function boolean(value: boolean): Buffer {
  return der(0x01, Buffer.from([value ? 0xff : 0]));
}

function octetString(value: Uint8Array): Buffer {
  return der(0x04, value);
}

function bitString(value: Uint8Array, unusedBits = 0): Buffer {
  return der(0x03, Buffer.concat([Buffer.from([unusedBits]), Buffer.from(value)]));
}

function utcTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  if (year < 1950 || year >= 2050) throw new Error("certificate date is outside UTCTime range");
  const two = (value: number) => value.toString().padStart(2, "0");
  return der(0x17, Buffer.from(
    `${two(year % 100)}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}` +
    `${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`,
    "ascii",
  ));
}

function name(commonName: string): Buffer {
  return sequence(set(sequence(oid("2.5.4.3"), utf8(commonName))));
}

function extension(id: string, value: Uint8Array, critical = false): Buffer {
  return sequence(oid(id), ...(critical ? [boolean(true)] : []), octetString(value));
}

function ipv4Bytes(value: string): Buffer | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map(Number);
  if (numbers.some((part, index) => !Number.isInteger(part) || part < 0 || part > 255 ||
      String(part) !== parts[index])) return null;
  return Buffer.from(numbers);
}

function subjectAltName(hosts: readonly string[]): Buffer {
  const names = hosts.map((host) => {
    const ip = ipv4Bytes(host);
    if (ip) return der(0x87, ip);
    if (!/^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u.test(host)) {
      throw new Error(`invalid TLS SAN host ${host}`);
    }
    return der(0x82, Buffer.from(host, "ascii"));
  });
  return sequence(...names);
}

function pem(label: string, bytes: Uint8Array): string {
  const base64 = Buffer.from(bytes).toString("base64").match(/.{1,64}/gu)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
}

export interface GeneratedBridgeCertificate {
  readonly privateKeyPem: string;
  readonly certificatePem: string;
  readonly fingerprint256: string;
}

export function generateBridgeCertificate(
  hostId: string,
  sanHosts: readonly string[],
  now = new Date(),
): GeneratedBridgeCertificate {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(hostId)) throw new Error("invalid Bridge host ID");
  const uniqueHosts = [...new Set(sanHosts)];
  if (uniqueHosts.length === 0 || uniqueHosts.length > 8) throw new Error("Bridge certificate requires 1-8 SAN hosts");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const subjectPublicKeyInfo = publicKey.export({ type: "spki", format: "der" });
  const signatureAlgorithm = sequence(oid("1.2.840.10045.4.3.2"));
  // The subject is shown to anything that opens a TLS connection to the port,
  // paired or not, so it carries no computer name. The Watch does not read it:
  // it trusts this exact certificate and matches the fixed name `localhost` in
  // the subject alternative names. Only newly generated certificates are
  // affected - an existing one is reused as it is, so no Watch needs re-pairing.
  const identity = name("VibeCoding Bridge");
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime());
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10);
  const extensions = sequence(
    extension("2.5.29.19", sequence(boolean(true)), true),
    extension("2.5.29.15", bitString(Buffer.from([0x84]), 2), true),
    extension("2.5.29.37", sequence(oid("1.3.6.1.5.5.7.3.1"))),
    extension("2.5.29.17", subjectAltName(uniqueHosts)),
  );
  const tbsCertificate = sequence(
    der(0xa0, integer(2)),
    integer(randomBytes(16)),
    signatureAlgorithm,
    identity,
    sequence(utcTime(notBefore), utcTime(notAfter)),
    identity,
    subjectPublicKeyInfo,
    der(0xa3, extensions),
  );
  const signer = createSign("sha256");
  signer.update(tbsCertificate);
  signer.end();
  const signature = signer.sign(createPrivateKey(privateKeyPem));
  const certificateDer = sequence(tbsCertificate, signatureAlgorithm, bitString(signature));
  const certificatePem = pem("CERTIFICATE", certificateDer);
  const certificate = new X509Certificate(certificatePem);
  if (!certificate.verify(createPublicKey(privateKeyPem))) throw new Error("generated certificate self-check failed");
  for (const host of uniqueHosts) {
    if (ipv4Bytes(host) ? certificate.checkIP(host) !== host : certificate.checkHost(host) !== host) {
      throw new Error(`generated certificate SAN self-check failed for ${host}`);
    }
  }
  return { privateKeyPem, certificatePem, fingerprint256: certificate.fingerprint256 };
}
