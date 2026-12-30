import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import test from "node:test";

import { preflightPairedWatchWifi, updatePairedWatchWifi } from "../src/pairing/wifi-maintenance.ts";
import { deriveWatchKey, WATCH_KEY_LABELS } from "../src/protocol/key-derivation.ts";
import type { PairingRequestTransport } from "../src/pairing/usb-transport.ts";

const key = Buffer.alloc(32, 0x52);
const challenge = "ABEiM0RVZneImaq7zN3u_w";

test("paired Wi-Fi maintenance authenticates and encrypts credentials without a new code", async () => {
  let decrypted: Record<string, unknown> | undefined;
  const transport: PairingRequestTransport = {
    request: async (endpoint, payload) => {
      if (endpoint === "maint-info") return Buffer.from(JSON.stringify({
        protocol: "vibecoding-maintenance/2",
        deviceId: "stopwatch-020000000001",
        sessionId: "watch-12345678",
        challenge,
        expiresIn: 180,
      }));
      assert.equal(endpoint, "maint-wifi");
      assert.equal(payload[0], 1);
      const nonce = payload.subarray(1, 13);
      const ciphertext = payload.subarray(13, -16);
      const tag = payload.subarray(-16);
      // Sealed under the labelled maintenance key; the pairing key itself must not open it.
      const direct = createDecipheriv("aes-256-gcm", key, nonce);
      direct.setAAD(Buffer.from(`vibecoding-maintenance/2\nstopwatch-020000000001\nwatch-12345678\n${challenge}`));
      direct.setAuthTag(tag);
      direct.update(ciphertext);
      assert.throws(() => direct.final());
      const decipher = createDecipheriv("aes-256-gcm",
        deriveWatchKey(key, WATCH_KEY_LABELS.maintenanceAead), nonce);
      decipher.setAAD(Buffer.from(`vibecoding-maintenance/2\nstopwatch-020000000001\nwatch-12345678\n${challenge}`));
      decipher.setAuthTag(tag);
      decrypted = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"));
      return Buffer.from('{"ok":true}');
    },
    close: async () => {},
  };
  const result = await updatePairedWatchWifi(transport, [{
    deviceId: "stopwatch-020000000001",
    sessionId: "watch-12345678",
    authKey: key,
    enabled: true,
    canControl: true,
  }], {
    bridgeHost: "example-mac.local",
    bridgePort: 9443,
    wifiSsid: "New Network",
    wifiPassword: "hidden-password",
    nonceForTest: Buffer.alloc(12, 0x11),
  });
  assert.equal(result.bridgeUrl, "https://example-mac.local:9443/v1/watch/exchange");
  assert.deepEqual(decrypted, {
    bridgeUrl: result.bridgeUrl,
    wifiSsid: "New Network",
    wifiPassword: "hidden-password",
  });
});

test("Wi-Fi maintenance rejects an unpaired Watch before sending credentials", async () => {
  let sentCredentials = false;
  const transport: PairingRequestTransport = {
    request: async (endpoint) => {
      if (endpoint === "maint-wifi") sentCredentials = true;
      return Buffer.from(JSON.stringify({
        protocol: "vibecoding-maintenance/2",
        deviceId: "stopwatch-020000000001",
        sessionId: "watch-not-paired",
        challenge,
        expiresIn: 180,
      }));
    },
    close: async () => {},
  };
  await assert.rejects(() => updatePairedWatchWifi(transport, [], {
    bridgeHost: "mac.local", bridgePort: 9443,
    wifiSsid: "Network", wifiPassword: "password123",
  }), /not paired/);
  assert.equal(sentCredentials, false);
});

test("Wi-Fi maintenance names old firmware instead of reporting a generic protocol error", async () => {
  const transport: PairingRequestTransport = {
    request: async () => Buffer.from(JSON.stringify({
      protocol: "vibecoding-maintenance/1",
      deviceId: "stopwatch-020000000001",
      sessionId: "watch-12345678",
      challenge,
      expiresIn: 180,
    })),
    close: async () => {},
  };
  await assert.rejects(() => preflightPairedWatchWifi(transport, []),
    /Update the Watch firmware; the existing pairing stays valid/u);
});
