import { existsSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export function idfPythonPath(root: string, platform = process.platform): string {
  const pathApi = platform === "win32" ? win32 : posix;
  const environment = pathApi.join(
    root,
    "firmware/toolchains/espressif-tools/python_env/idf5.5_py3.12_env",
  );
  return platform === "win32"
    ? win32.join(environment, "Scripts/python.exe")
    : posix.join(environment, "bin/python");
}

export function firmwareTestArguments(
  testFiles: readonly string[],
  platform = process.platform,
): string[] {
  // --test-force-exit: on a loaded Windows machine a test file occasionally
  // finished every test and then never exited (only its stdio handles left), which
  // hung the firmware gate indefinitely. --test-timeout bounds a single stuck test.
  // Neither changes a result: a failing or timed-out test still fails the gate.
  return platform === "win32"
    ? ["--test", "--test-concurrency=1", "--test-force-exit", "--test-timeout=180000", ...testFiles]
    : ["--test", ...testFiles];
}

interface ShellScriptInvocationOptions {
  readonly platform?: NodeJS.Platform;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
}

export function shellScriptInvocation(
  scriptPath: string,
  options: ShellScriptInvocationOptions = {},
): { readonly executable: string; readonly args: readonly string[] } {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { executable: scriptPath, args: [] };
  const environment = options.environment ?? process.env;
  const exists = options.exists ?? existsSync;
  const candidates = [
    environment.VIBECODING_BASH_EXECUTABLE,
    environment.LOCALAPPDATA
      ? win32.join(environment.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe")
      : undefined,
    environment.ProgramFiles
      ? win32.join(environment.ProgramFiles, "Git", "bin", "bash.exe")
      : undefined,
    environment["ProgramFiles(x86)"]
      ? win32.join(environment["ProgramFiles(x86)"]!, "Git", "bin", "bash.exe")
      : undefined,
  ].filter((candidate): candidate is string => Boolean(candidate));
  const bash = candidates.find(exists);
  if (!bash) throw new Error("Git Bash is required to run firmware shell scripts on Windows");
  return { executable: bash, args: [scriptPath] };
}

export function firmwareHostFixtureInvocation(
  root: string,
  platform = process.platform,
  nodeExecutable = process.execPath,
): { readonly executable: string; readonly args: readonly string[] } {
  const pathApi = platform === "win32" ? win32 : posix;
  if (platform === "win32") {
    return {
      executable: nodeExecutable,
      args: [pathApi.join(root, "bridge", "src", "firmware", "run-host-fixtures.ts")],
    };
  }
  return {
    executable: pathApi.join(root, "firmware", "vibecoding-stopwatch", "scripts", "run_host_fixtures.sh"),
    args: [],
  };
}

/**
 * `standard` is the only flashable firmware and always links the BLE runtime.
 * `no-ble-baseline` is the same project built with VIBECODING_BLE_RUNTIME=OFF;
 * firmware:review --scope full builds it only to measure the static DIRAM cost
 * of BLE, and it is never reviewed for flashing.
 */
export type FirmwareBuildProfile = "standard" | "no-ble-baseline";

export function firmwareBuildDirectory(
  root: string,
  profile: FirmwareBuildProfile,
  platform = process.platform,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const pathApi = platform === "win32" ? win32 : posix;
  const firmware = pathApi.join(root, "firmware", "vibecoding-stopwatch");
  if (profile === "standard") return pathApi.join(firmware, "build");
  if (platform === "win32") {
    // A short path outside the checkout keeps Windows under its path limits.
    return environment.VIBECODING_NO_BLE_BASELINE_BUILD_DIR
      ?? (environment.LOCALAPPDATA
        ? win32.join(environment.LOCALAPPDATA, "VibeCoding", "build", "stopwatch-no-ble-baseline")
        : win32.join(firmware, "build-no-ble-baseline"));
  }
  return pathApi.join(firmware, "build-no-ble-baseline");
}

export function firmwareBuildInvocation(
  root: string,
  profile: FirmwareBuildProfile,
  options: ShellScriptInvocationOptions = {},
): {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
} {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const pathApi = platform === "win32" ? win32 : posix;
  const firmware = pathApi.join(root, "firmware", "vibecoding-stopwatch");
  if (platform !== "win32") {
    const script = pathApi.join(firmware, "scripts",
      profile === "standard" ? "build_locked_idf.sh" : "build_no_ble_baseline.sh");
    const command = shellScriptInvocation(script, options);
    return { ...command, cwd: root, environment: { ...environment } };
  }
  const resolveRealPath = options.realpath ?? realpathSync;
  const idfPath = resolveRealPath(win32.join(root, "firmware", "toolchains", "esp-idf-v5.5.4"));
  const toolsPath = resolveRealPath(win32.join(root, "firmware", "toolchains", "espressif-tools"));
  const pathEntries = [
    win32.join(toolsPath, "tools", "cmake", "3.30.2", "bin"),
    win32.join(toolsPath, "tools", "ninja", "1.12.1"),
    win32.join(toolsPath, "tools", "xtensa-esp-elf", "esp-14.2.0_20260121", "xtensa-esp-elf", "bin"),
    environment.PATH ?? "",
  ].filter(Boolean);
  const args = [win32.join(idfPath, "tools", "idf.py")];
  if (profile === "no-ble-baseline") {
    const buildDirectory = firmwareBuildDirectory(root, profile, platform, environment);
    args.push("-B", buildDirectory, "-D", "VIBECODING_BLE_RUNTIME=OFF");
  } else {
    // Explicit, so a build directory last configured as the baseline cannot
    // silently produce a candidate without BLE.
    args.push("-D", "VIBECODING_BLE_RUNTIME=ON");
  }
  args.push("reconfigure", "build");
  const cmakePath = (path: string): string => path.replaceAll("\\", "/");
  return {
    executable: win32.join(toolsPath, "python_env", "idf5.5_py3.12_env", "Scripts", "python.exe"),
    args,
    cwd: firmware,
    environment: {
      ...environment,
      IDF_PATH: cmakePath(idfPath),
      IDF_TOOLS_PATH: cmakePath(toolsPath),
      IDF_PYTHON_ENV_PATH: cmakePath(win32.join(toolsPath, "python_env", "idf5.5_py3.12_env")),
      ESP_ROM_ELF_DIR: cmakePath(win32.join(toolsPath, "tools", "esp-rom-elfs", "20241011")),
      PATH: pathEntries.join(win32.delimiter),
    },
  };
}
