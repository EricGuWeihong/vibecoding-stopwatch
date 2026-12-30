import assert from "node:assert/strict";
import { X509Certificate, createPrivateKey, sign, verify } from "node:crypto";
import test from "node:test";

import { generateBridgeCertificate } from "../src/pairing/tls-certificate.ts";

test("Bridge TLS generator creates a self-signed P-256 server certificate with exact SANs", () => {
  const generated = generateBridgeCertificate(
    "macbook-air",
    ["192.168.1.20", "vibecoding.local", "localhost"],
    new Date("2026-08-11T00:00:00Z"),
  );
  const certificate = new X509Certificate(generated.certificatePem);
  assert.equal(certificate.checkIP("192.168.1.20"), "192.168.1.20");
  assert.equal(certificate.checkHost("vibecoding.local"), "vibecoding.local");
  assert.equal(certificate.ca, true);
  assert.match(generated.fingerprint256, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u);
  const privateKey = createPrivateKey(generated.privateKeyPem);
  const signature = sign("sha256", Buffer.from("bridge-key-check"), privateKey);
  assert.equal(verify("sha256", Buffer.from("bridge-key-check"), certificate.publicKey, signature), true);
});

test("Bridge TLS generator rejects ambiguous or unsupported SAN input", () => {
  assert.throws(() => generateBridgeCertificate("bad host", ["127.0.0.1"]), /host ID/);
  assert.throws(() => generateBridgeCertificate("host", []), /SAN/);
  assert.throws(() => generateBridgeCertificate("host", ["https://bad"]), /SAN host/);
});
