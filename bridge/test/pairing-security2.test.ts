import assert from "node:assert/strict";
import test from "node:test";

import { EspressifSecurity2Client, security2TestEncoding } from "../src/pairing/security2.ts";
import { EspressifSrp6aClient } from "../src/pairing/srp6a.ts";

const EPHEMERAL = Buffer.from("80112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
const SALT = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const DEVICE_PUBLIC_KEY = Buffer.from([
  "8a9217f32c607174bff4ef29ac074c267c63194a51c2632bacfaeb40a742e3783cb46283ae5efdd728cad230c4924ce2b909ef0b5e950c0f521c730c0a71d546",
  "dee9f9160e9fec3ecb288ded27aead4575c8bca68e49ada7c0781a23c88750cfb637d92dc047f51c346d61ef660f90707eb8b9819939c265bd4b2c8671e0cd8",
  "6fa0c1c02a86e793df926e5a33b664530169cf0b6fa8a2227c551342b70adf16b4c2ec8b6428306111fa1fd490829d959e9fb2df638deee5ac4c6c6dd8ac81",
  "ea38fa4c644282e4f487646eaef10542b533b6bf73d763b2cf962e5336fcbffbc709afa824dd269e91f00db5cdb6631db321a51e90591c9e0448b792a33d732",
  "c1d1ce14625a0c54a053313d2ab007a536b5c98c99d02bb14483aff0b603814da59412e54fc91b6713a6842068c91cf321f446b9162e9ac403467e770d5e0d",
  "5fca36e296618512da4f539ecc8368d3bd080c8ab311faeb1bf0547869dc31d12f488372c820bdab60d4cc973adcdf306ba4fb9999fb79b32917c9dfc7e1f5a1680e95",
].join(""), "hex");
const CLIENT_PUBLIC_KEY = [
  "7f16755b23b61337fbf4ff9e4537ed5a803365e4186f05bad8fb66f77068bde02f90d7affcd92fc34d34a66116ba330a980a2d4f2406c3693646e6b79daedbfbec0f1d5e390f2368351f864040e747c63a5f6cda0a1f119b3e171acf69b2b9fbaf34c5231f0f86ed7d141bd232bccb83e6c48b6742dae0777b669c6c32022edd1",
  "ccdadc30a689dba8a61ec24ba59012717489173ee5bc4d36c9c99bd8caef455283fd0a272e2f1f579bde6382919f9f2691787e8e136a0aaaa5036cf49c3977bf127f8bbb78b9a51d48e578c20494ecb2435ca0692b34d46ec0a9cc10a1561b5afecd6a1711f7ad3431c2f0d4263d4dc074c819f98283f37de6c5abae5f397db597",
  "4292f8c39529074cf242dbca9d54e42c6d50754ffef5607f0186dfa3796444333bfbb9a34f2fc63a1fa375ff0bcad6a40366f82436c4fd08f6cc426dbabefda973ce286b057dc8eb808046fe3dbd711241f0c7d64e5b727344c412066d87449faa60b6ea9ea3c5a6a2a23abff3f9ba9676262f366f39bf0eda1dbe1a490f8",
].join("");
const CLIENT_PROOF = "22952daf1695625c0a3640dd5442abfe671dbd2cd52d0f68beeb833a43e06c3487f209fc1cdf32871c558b40b9cd6b18ff6e5eaac43fe8c93e6b6b356b4d9aaa";
const SESSION_KEY = "1c915e7b49f42a138b1b92196ad488e99da88607a3b12e89c36cfe0273cd1b0ff50b399184ebf80f2adc7e73f49c9c4ed9d9fe4ca0b0444f251c725a553bf078";
const DEVICE_PROOF = Buffer.from("d5423be8b7e00cf28a555daab0b40b08a6b6fbc5fa100f2a706b4969bc8def52e6b7c92c5a664b5478ed140b8b68a2d20e14d61c6f20b215947f9f644c587ab9", "hex");

test("SRP6a matches the locked ESP-IDF v5.5.4 Python oracle", () => {
  const client = new EspressifSrp6aClient("vibe-123456", "654321", EPHEMERAL);
  assert.equal(client.clientPublicKey.toString("hex"), CLIENT_PUBLIC_KEY);
  const result = client.processChallenge(SALT, DEVICE_PUBLIC_KEY);
  assert.equal(result.clientProof.toString("hex"), CLIENT_PROOF);
  assert.equal(result.sessionKey.toString("hex"), SESSION_KEY);
  assert.equal(client.verifyDeviceProof(DEVICE_PROOF).toString("hex"), SESSION_KEY);
  assert.throws(() => new EspressifSrp6aClient("u", "p", EPHEMERAL).processChallenge(SALT, Buffer.alloc(384)), /unsafe/);
});

test("Security2 handshake and AES-GCM match the ESP-IDF v5.5.4 oracle", () => {
  const client = new EspressifSecurity2Client("vibe-123456", "654321", EPHEMERAL);
  const command0 = client.createCommand0();
  assert.equal(command0.includes(Buffer.from("vibe-123456")), true);
  const command1 = client.processResponse0(security2TestEncoding.encodeResponse0(DEVICE_PUBLIC_KEY, SALT));
  assert.equal(command1.includes(Buffer.from(CLIENT_PROOF, "hex")), true);
  client.processResponse1(security2TestEncoding.encodeResponse1(DEVICE_PROOF, Buffer.from("010203040506070800000001", "hex")));
  assert.equal(client.established, true);
  assert.equal(client.encrypt(Buffer.from("vibe-config")).toString("hex"), "056ec87b31f06dbe9f60892b9381420d4824c5a3317273d085f78d");
});

test("Security2 rejects bad proof, bad nonce and out-of-sequence calls", () => {
  const badProof = new EspressifSecurity2Client("vibe-123456", "654321", EPHEMERAL);
  assert.throws(() => badProof.processResponse0(Buffer.alloc(0)), /sequence/);
  badProof.createCommand0();
  badProof.processResponse0(security2TestEncoding.encodeResponse0(DEVICE_PUBLIC_KEY, SALT));
  assert.throws(() => badProof.processResponse1(security2TestEncoding.encodeResponse1(Buffer.alloc(64), Buffer.alloc(12))), /proof/);

  const badNonce = new EspressifSecurity2Client("vibe-123456", "654321", EPHEMERAL);
  badNonce.createCommand0();
  badNonce.processResponse0(security2TestEncoding.encodeResponse0(DEVICE_PUBLIC_KEY, SALT));
  assert.throws(() => badNonce.processResponse1(security2TestEncoding.encodeResponse1(DEVICE_PROOF, Buffer.alloc(11))), /12 bytes/);
});
