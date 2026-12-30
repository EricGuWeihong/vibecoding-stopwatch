import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import {
  firmwareBuildDirectory,
  firmwareBuildInvocation,
  firmwareHostFixtureInvocation,
  firmwareTestArguments,
  idfPythonPath,
  shellScriptInvocation,
} from "../src/firmware/idf-toolchain-paths.ts";

test("shares the short Windows BLE probe build directory with artifact review", () => {
  assert.equal(firmwareBuildDirectory("C:\\workspace", "ble-probe", "win32", {
    LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\build\\stopwatch-ble-probe");
  assert.equal(firmwareBuildDirectory("/workspace", "ble-probe", "darwin"),
    "/workspace/firmware/vibecoding-stopwatch/build-ble-probe");
});

test("runs host fixtures through the native Node runner on Windows", () => {
  assert.deepEqual(
    firmwareHostFixtureInvocation("C:\\workspace", "win32", "C:\\node\\node.exe"),
    {
      executable: "C:\\node\\node.exe",
      args: ["C:\\workspace\\bridge\\src\\firmware\\run-host-fixtures.ts"],
    },
  );
});

test("preserves the existing host fixture shell script on macOS", () => {
  assert.deepEqual(
    firmwareHostFixtureInvocation("/workspace", "darwin"),
    {
      executable: "/workspace/firmware/vibecoding-stopwatch/scripts/run_host_fixtures.sh",
      args: [],
    },
  );
});

test("resolves the locked ESP-IDF Python executable on Windows", () => {
  assert.equal(
    idfPythonPath("C:\\workspace", "win32"),
    join("C:\\workspace", "firmware/toolchains/espressif-tools/python_env/idf5.5_py3.12_env/Scripts/python.exe"),
  );
});

test("preserves the locked ESP-IDF Python path on macOS", () => {
  assert.equal(
    idfPythonPath("/workspace", "darwin"),
    "/workspace/firmware/toolchains/espressif-tools/python_env/idf5.5_py3.12_env/bin/python",
  );
});

test("serializes firmware review tests on Windows", () => {
  assert.deepEqual(
    firmwareTestArguments(["bridge/test/a.test.ts"], "win32"),
    ["--test", "--test-concurrency=1", "--test-force-exit", "--test-timeout=180000", "bridge/test/a.test.ts"],
  );
});

test("preserves default firmware review test concurrency on macOS", () => {
  assert.deepEqual(
    firmwareTestArguments(["bridge/test/a.test.ts"], "darwin"),
    ["--test", "bridge/test/a.test.ts"],
  );
});

test("runs firmware shell scripts through the current-user Git Bash on Windows", () => {
  const bash = "C:\\Users\\tester\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
  assert.deepEqual(shellScriptInvocation("C:\\workspace\\build.sh", {
    platform: "win32",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
    exists: (path) => path === bash,
  }), { executable: bash, args: ["C:\\workspace\\build.sh"] });
});

test("executes firmware shell scripts directly on macOS", () => {
  assert.deepEqual(shellScriptInvocation("/workspace/build.sh", { platform: "darwin" }),
    { executable: "/workspace/build.sh", args: [] });
});

test("runs the stable firmware build natively on Windows", () => {
  const invocation = firmwareBuildInvocation("C:\\workspace", "stable", {
    platform: "win32", environment: { PATH: "C:\\Windows\\System32" },
    realpath: (path) => path.endsWith("esp-idf-v5.5.4")
      ? "C:\\idf\\esp-idf-v5.5.4"
      : "C:\\idf\\tools",
  });
  assert.equal(invocation.executable,
    "C:\\idf\\tools\\python_env\\idf5.5_py3.12_env\\Scripts\\python.exe");
  assert.deepEqual(invocation.args.slice(-2), ["reconfigure", "build"]);
  assert.equal(invocation.cwd, "C:\\workspace\\firmware\\vibecoding-stopwatch");
  assert.equal(invocation.environment.IDF_PATH, "C:/idf/esp-idf-v5.5.4");
  assert.match(invocation.environment.PATH ?? "", /cmake\\3\.30\.2\\bin/u);
});

test("uses a short current-user build directory for the Windows BLE probe", () => {
  const invocation = firmwareBuildInvocation("C:\\workspace", "ble-probe", {
    platform: "win32",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local", PATH: "C:\\Windows\\System32" },
    realpath: (path) => path.endsWith("esp-idf-v5.5.4")
      ? "C:\\idf\\esp-idf-v5.5.4"
      : "C:\\idf\\tools",
  });
  assert.deepEqual(invocation.args.slice(1, 5), [
    "-B", "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\build\\stopwatch-ble-probe",
    "-D", "VIBECODING_BLE_LINK_PROBE=ON",
  ]);
});

test("keeps the macOS BLE probe build on its reviewed shell script", () => {
  const invocation = firmwareBuildInvocation("/workspace", "ble-probe", { platform: "darwin" });
  assert.equal(invocation.executable,
    "/workspace/firmware/vibecoding-stopwatch/scripts/build_ble_link_probe.sh");
  assert.deepEqual(invocation.args, []);
});
