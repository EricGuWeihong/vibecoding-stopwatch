import { existsSync } from "node:fs";
import { win32 } from "node:path";

/**
 * Absolute paths for the programs the Bridge starts on Windows.
 *
 * Starting a child by bare name (`powershell.exe`) lets Windows choose which
 * file that is, and the search begins in the current directory before it
 * reaches System32. A file of the same name dropped into a project folder would
 * then run in place of the system tool - with the Bridge's access to pairing
 * keys. Every Windows launch therefore names its executable in full.
 */
type Environment = Readonly<Record<string, string | undefined>>;

function systemRoot(environment: Environment): string {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT ?? environment.windir;
  return root && /^[A-Za-z]:\\[^\x00-\x1f"<>|*?]*$/u.test(root) ? root : "C:\\Windows";
}

export function windowsSystemExecutable(name: string, environment: Environment = process.env): string {
  if (!/^[A-Za-z0-9._-]+\.exe$/u.test(name)) throw new Error("Invalid Windows system executable name");
  return win32.join(systemRoot(environment), "System32", name);
}

export function windowsPowerShellPath(environment: Environment = process.env): string {
  return win32.join(systemRoot(environment), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** PowerShell source for the absolute path of a System32 tool, for use after `&`. */
export function powerShellSystemTool(name: string): string {
  if (!/^[A-Za-z0-9._-]+\.exe$/u.test(name)) throw new Error("Invalid Windows system executable name");
  return `(Join-Path $env:SystemRoot 'System32\\${name}')`;
}

export interface ResolveExecutableOptions {
  readonly platform?: NodeJS.Platform;
  readonly environment?: Environment;
  readonly exists?: (path: string) => boolean;
  /** Absolute directories tried before PATH, for tools with a well-known home. */
  readonly knownDirectories?: readonly string[];
}

/**
 * Resolves a program that is installed per user and so has no fixed location
 * (`claude`, `codex`, the Python launcher) to an absolute path.
 *
 * Only absolute directories are searched - the known ones first, then the
 * absolute entries of PATH. The current directory and relative PATH entries are
 * never consulted, which is exactly the part of the Windows search this exists
 * to remove. A name that is already a path is returned untouched, and on other
 * platforms the name is returned as given because `execvp` does not search the
 * current directory.
 *
 * When nothing is found the result is a path that cannot exist, so the caller's
 * ordinary "not installed" handling runs instead of a second, unsafe search.
 */
export function resolveExecutable(name: string, options: ResolveExecutableOptions = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || /[\\/]/u.test(name)) return name;
  const environment = options.environment ?? process.env;
  const exists = options.exists ?? existsSync;
  const names = /\.(?:exe|com)$/iu.test(name) ? [name] : [`${name}.exe`, `${name}.com`];
  const pathValue = environment.Path ?? environment.PATH ?? "";
  const directories = [
    ...(options.knownDirectories ?? []),
    ...pathValue.split(";").map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1")),
  ].filter((directory) => win32.isAbsolute(directory) && /^(?:[A-Za-z]:\\|\\\\)/u.test(directory));
  for (const directory of directories) {
    for (const candidate of names) {
      const path = win32.join(directory, candidate);
      if (exists(path)) return path;
    }
  }
  return win32.join(systemRoot(environment), "System32", "vibecoding-not-installed", names[0]!);
}

/** The Python launcher: installed for all users under the Windows directory, or per user. */
export function windowsPythonLauncher(options: ResolveExecutableOptions = {}): string {
  const environment = options.environment ?? process.env;
  const local = environment.LOCALAPPDATA;
  return resolveExecutable("py.exe", {
    ...options,
    platform: "win32",
    knownDirectories: [
      systemRoot(environment),
      ...(local && win32.isAbsolute(local) ? [win32.join(local, "Programs", "Python", "Launcher")] : []),
    ],
  });
}
