import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadBridgeRuntimeConfig, loadBridgeRuntimeConfigFile } from "../src/runtime/runtime-config.ts";
import { atomicPrivateWrite } from "../src/runtime/device-registry.ts";

test("runtime config loads explicit cross-platform paths and TLS material", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-runtime-"));
  const keyPath = join(directory, "bridge-key.pem");
  const certPath = join(directory, "bridge-cert.pem");
  const registryPath = join(directory, "devices.json");
  await Promise.all([
    atomicPrivateWrite(keyPath, "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n"),
    atomicPrivateWrite(certPath, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n"),
    atomicPrivateWrite(registryPath, "{}"),
  ]);
  const config = await loadBridgeRuntimeConfig({
    VIBECODING_HOST_ID: "macbook-air",
    VIBECODING_LISTEN_HOST: "0.0.0.0",
    VIBECODING_PORT: "9443",
    VIBECODING_TLS_KEY: keyPath,
    VIBECODING_TLS_CERT: certPath,
    VIBECODING_DEVICE_REGISTRY: registryPath,
  });
  assert.equal(config.hostId, "macbook-air");
  assert.equal(config.listenHost, "0.0.0.0");
  assert.equal(config.port, 9443);
  assert.equal(config.deviceRegistryPath, registryPath);
});

test("runtime config fails closed for implicit TLS or ambiguous bind hosts", async () => {
  await assert.rejects(() => loadBridgeRuntimeConfig({ VIBECODING_HOST_ID: "host" }), /VIBECODING_TLS_KEY/);
  await assert.rejects(() => loadBridgeRuntimeConfig({
    VIBECODING_HOST_ID: "host",
    VIBECODING_LISTEN_HOST: "bridge.local",
    VIBECODING_TLS_KEY: "missing",
    VIBECODING_TLS_CERT: "missing",
    VIBECODING_DEVICE_REGISTRY: "missing",
  }), /LISTEN_HOST/);
});

test("runtime config file is strict and resolves the same cross-platform paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-runtime-file-"));
  const keyPath = join(directory, "bridge-key.pem");
  const certPath = join(directory, "bridge-cert.pem");
  const registryPath = join(directory, "devices.json");
  const runtimePath = join(directory, "runtime.json");
  await Promise.all([
    atomicPrivateWrite(keyPath, "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n"),
    atomicPrivateWrite(certPath, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n"),
    atomicPrivateWrite(registryPath, "{}"),
    atomicPrivateWrite(runtimePath, JSON.stringify({
      version: 1, hostId: "host", listenHost: "0.0.0.0", port: 9443,
      tlsKeyPath: keyPath, tlsCertPath: certPath, deviceRegistryPath: registryPath,
    })),
  ]);
  const config = await loadBridgeRuntimeConfigFile(runtimePath);
  assert.equal(config.hostId, "host");
  assert.equal(config.deviceRegistryPath, registryPath);
});
