import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadBleHelperConfig, verifyBleHelperExecutable } from "../src/runtime/ble-helper-config.ts";
import { main as configureBleHelper, parseBleHelperSetupArguments } from "../src/runtime/ble-helper-config-cli.ts";
import { atomicPrivateWrite } from "../src/runtime/device-registry.ts";

test("BLE helper config is optional, strict and points to an existing current-user executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-ble-config-"));
  const config = join(root, "ble-helper.json");
  assert.equal(await loadBleHelperConfig(config, "darwin"), null);
  const executable = join(root, "VibeCodingBleHelper");
  await writeFile(executable, "helper");
  const executableSha256 = createHash("sha256").update("helper").digest("hex");
  await writeFile(config, JSON.stringify({ version: 2, executablePath: executable, executableSha256 }));
  assert.deepEqual(await loadBleHelperConfig(config, "darwin"), { executablePath: executable, executableSha256 });
  await writeFile(config, JSON.stringify({ version: 2, executablePath: executable, executableSha256,
    token: "must-not-exist" }));
  await assert.rejects(loadBleHelperConfig(config, "darwin"), /fields/);
  await writeFile(config, JSON.stringify({ version: 2, executablePath: executable,
    executableSha256: "0".repeat(64) }));
  await assert.rejects(verifyBleHelperExecutable(executable, "0".repeat(64)), /pinned SHA-256/);
});

test("BLE helper setup writes a private strict config without administrator paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-ble-setup-"));
  const executable = join(root, "VibeCodingBleHelper");
  await writeFile(executable, "helper");
  assert.deepEqual(parseBleHelperSetupArguments(["--helper", executable, "--config-dir", root], "darwin"),
    { executablePath: executable, configDirectory: root });
  assert.throws(() => parseBleHelperSetupArguments([], "win32"), /requires --helper/);
  await configureBleHelper(["--helper", executable, "--config-dir", root]);
  const saved = JSON.parse(await readFile(join(root, "ble-helper.json"), "utf8"));
  assert.deepEqual(saved, { version: 2, executablePath: executable,
    executableSha256: createHash("sha256").update("helper").digest("hex") });
});

test("Windows BLE helper config accepts an absolute user path without requiring admin locations", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-ble-config-win-"));
  const config = join(root, "ble-helper.json");
  // Written the way the setup command writes it: the config names a program
  // to run, so it is only accepted from a file private to this user.
  await atomicPrivateWrite(config, JSON.stringify({ version: 2,
    executablePath: "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\VibeCodingBleHelper.exe",
    executableSha256: "a".repeat(64) }));
  await assert.rejects(loadBleHelperConfig(config, "win32"), /ENOENT/u);
});
