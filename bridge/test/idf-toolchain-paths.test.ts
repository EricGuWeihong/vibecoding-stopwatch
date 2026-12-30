import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  firmwareBuildDirectory,
  firmwareBuildInvocation,
  firmwareHostFixtureInvocation,
  firmwareTestArguments,
  idfPythonPath,
  shellScriptInvocation,
} from "../src/firmware/idf-toolchain-paths.ts";

test("places the no-BLE baseline in a short directory and the standard build in the checkout", () => {
  assert.equal(firmwareBuildDirectory("C:\\workspace", "no-ble-baseline", "win32", {
    LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\build\\stopwatch-no-ble-baseline");
  assert.equal(firmwareBuildDirectory("C:\\workspace", "no-ble-baseline", "win32", {
    LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local", VIBECODING_NO_BLE_BASELINE_BUILD_DIR: "D:\\probe\\baseline",
  }), "D:\\probe\\baseline");
  // The retired variable no longer redirects anything.
  assert.equal(firmwareBuildDirectory("C:\\workspace", "no-ble-baseline", "win32", {
    LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local", VIBECODING_BLE_PROBE_BUILD_DIR: "D:\\old-probe",
  }), "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\build\\stopwatch-no-ble-baseline");
  assert.equal(firmwareBuildDirectory("/workspace", "no-ble-baseline", "darwin"),
    "/workspace/firmware/vibecoding-stopwatch/build-no-ble-baseline");
  assert.equal(firmwareBuildDirectory("C:\\workspace", "standard", "win32", {}),
    "C:\\workspace\\firmware\\vibecoding-stopwatch\\build");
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

test("runs the standard firmware build natively on Windows with the BLE runtime forced on", () => {
  const invocation = firmwareBuildInvocation("C:\\workspace", "standard", {
    platform: "win32", environment: { PATH: "C:\\Windows\\System32" },
    realpath: (path) => path.endsWith("esp-idf-v5.5.4")
      ? "C:\\idf\\esp-idf-v5.5.4"
      : "C:\\idf\\tools",
  });
  assert.equal(invocation.executable,
    "C:\\idf\\tools\\python_env\\idf5.5_py3.12_env\\Scripts\\python.exe");
  assert.deepEqual(invocation.args.slice(1), ["-D", "VIBECODING_BLE_RUNTIME=ON", "reconfigure", "build"]);
  assert.equal(invocation.cwd, "C:\\workspace\\firmware\\vibecoding-stopwatch");
  assert.equal(invocation.environment.IDF_PATH, "C:/idf/esp-idf-v5.5.4");
  assert.match(invocation.environment.PATH ?? "", /cmake\\3\.30\.2\\bin/u);
});

test("builds the no-BLE baseline in its own directory with the BLE runtime off", () => {
  const invocation = firmwareBuildInvocation("C:\\workspace", "no-ble-baseline", {
    platform: "win32",
    environment: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local", PATH: "C:\\Windows\\System32" },
    realpath: (path) => path.endsWith("esp-idf-v5.5.4")
      ? "C:\\idf\\esp-idf-v5.5.4"
      : "C:\\idf\\tools",
  });
  assert.deepEqual(invocation.args.slice(1, 5), [
    "-B", "C:\\Users\\tester\\AppData\\Local\\VibeCoding\\build\\stopwatch-no-ble-baseline",
    "-D", "VIBECODING_BLE_RUNTIME=OFF",
  ]);
});

test("keeps the macOS builds on their reviewed shell scripts", () => {
  assert.equal(firmwareBuildInvocation("/workspace", "standard", { platform: "darwin" }).executable,
    "/workspace/firmware/vibecoding-stopwatch/scripts/build_locked_idf.sh");
  const invocation = firmwareBuildInvocation("/workspace", "no-ble-baseline", { platform: "darwin" });
  assert.equal(invocation.executable,
    "/workspace/firmware/vibecoding-stopwatch/scripts/build_no_ble_baseline.sh");
  assert.deepEqual(invocation.args, []);
});

test("BLE runtime is on by default and only the baseline turns it off", async () => {
  const project = await readFile(resolve("firmware/vibecoding-stopwatch/CMakeLists.txt"), "utf8");
  const option = project.indexOf('option(VIBECODING_BLE_RUNTIME "Link and start the BLE transport" ON)');
  // Declared before project() so main/CMakeLists.txt sees it on the first configure.
  assert.ok(option >= 0 && option < project.indexOf("project(StopWatch-UserDemo)"));
  assert.doesNotMatch(project, /--undefined/u);
  const main = await readFile(resolve("firmware/vibecoding-stopwatch/main/CMakeLists.txt"), "utf8");
  assert.match(main, /if\(VIBECODING_BLE_RUNTIME\)\s+target_compile_definitions\(\$\{COMPONENT_LIB\} PRIVATE VIBECODING_BLE_RUNTIME=1\)/u);
  const standard = await readFile(resolve("firmware/vibecoding-stopwatch/scripts/build_locked_idf.sh"), "utf8");
  assert.match(standard, /-D VIBECODING_BLE_RUNTIME=ON reconfigure build/u);
  const baseline = await readFile(resolve("firmware/vibecoding-stopwatch/scripts/build_no_ble_baseline.sh"), "utf8");
  assert.match(baseline, /-B build-no-ble-baseline -D VIBECODING_BLE_RUNTIME=OFF reconfigure build/u);
});
