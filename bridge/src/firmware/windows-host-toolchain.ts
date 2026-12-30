import { existsSync } from "node:fs";
import { win32 } from "node:path";

const PORTABLE_SDK_VERSION = "10.0.26100.0";

export function parseWindowsEnvironmentBlock(output: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const line of output.split(/\r?\n/u)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    environment[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return environment;
}

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(environment).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? environment[key] : undefined;
}

export function requireOfficialWindowsSdk(
  environment: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = existsSync,
): string {
  const include = environmentValue(environment, "INCLUDE") ?? "";
  const ucrt = include.split(";").find((entry) =>
    /(?:\\Windows Kits\\10\\Include\\[^\\]+|\\VibeCoding\\toolchains\\windows-sdk-nuget-[^\\]+\\c\\Include\\[^\\]+)\\ucrt$/iu.test(entry)
    && exists(win32.join(entry, "assert.h"))
  );
  if (!ucrt) {
    throw new Error(
      "Microsoft Windows SDK with UCRT headers is required for Windows firmware host fixtures; "
      + "install the official Microsoft.WindowsSDK.10.0.26100 package through an approved administrator channel",
    );
  }
  return ucrt;
}

export function applyPortableWindowsSdk(
  environment: NodeJS.ProcessEnv,
  root: string,
  exists: (path: string) => boolean = existsSync,
): NodeJS.ProcessEnv {
  const includeRoot = win32.join(root, "c", "Include", PORTABLE_SDK_VERSION);
  const ucrtLibrary = win32.join(root, "c", "ucrt", "x64");
  const umLibrary = win32.join(root, "c", "um", "x64");
  const binaryRoot = win32.join(root, "c", "bin", PORTABLE_SDK_VERSION, "x64");
  const required = [
    win32.join(includeRoot, "ucrt", "assert.h"),
    win32.join(includeRoot, "um", "Windows.h"),
    win32.join(ucrtLibrary, "ucrt.lib"),
    win32.join(umLibrary, "kernel32.lib"),
  ];
  if (!required.every(exists)) {
    throw new Error(`Portable Microsoft Windows SDK is incomplete: ${root}`);
  }
  const append = (name: string, entries: readonly string[]): string => {
    const current = environmentValue(environment, name);
    return [...entries, ...(current ? [current] : [])].join(";");
  };
  return {
    ...environment,
    INCLUDE: append("INCLUDE", [
      win32.join(includeRoot, "ucrt"),
      win32.join(includeRoot, "shared"),
      win32.join(includeRoot, "um"),
      win32.join(includeRoot, "winrt"),
      win32.join(includeRoot, "cppwinrt"),
    ]),
    LIB: append("LIB", [ucrtLibrary, umLibrary]),
    PATH: append("PATH", [binaryRoot]),
  };
}
