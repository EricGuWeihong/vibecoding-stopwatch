import assert from "node:assert/strict";
import test from "node:test";
import { windowsBridgeHostname } from "../src/network/bridge-hostname.ts";

test("Windows discovery name follows the stable paired host ID", () => {
  assert.equal(windowsBridgeHostname("desktop-example"), "vibecoding-desktop-example.local");
  assert.equal(windowsBridgeHostname("DESKTOP-EXAMPLE"), "vibecoding-desktop-example.local");
});

test("DNS labels stay bounded and punctuation does not collapse different identities", () => {
  const longId = "computer-" + "a".repeat(87);
  const name = windowsBridgeHostname(longId);
  assert.ok(name.split(".")[0].length <= 63);
  assert.match(name, /^vibecoding-[a-z0-9-]+\.local$/u);
  assert.equal(name, windowsBridgeHostname(longId));
  assert.notEqual(name, windowsBridgeHostname(longId.slice(0, -1) + "b"));
  assert.notEqual(windowsBridgeHostname("work.pc"), windowsBridgeHostname("work-pc"));
  assert.notEqual(windowsBridgeHostname("work_pc"), windowsBridgeHostname("work-pc"));
  assert.match(windowsBridgeHostname("work-pc-"), /^vibecoding-[a-z0-9-]*[a-z0-9]\.local$/u);
});

test("Invalid discovery identities fail closed", () => {
  for (const invalid of ["", "-pc", "a".repeat(97), "Surface Laptop", "pc\n", "pc/other"]) {
    assert.throws(() => windowsBridgeHostname(invalid), /invalid Bridge host ID/u);
  }
});
