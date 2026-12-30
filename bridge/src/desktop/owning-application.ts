import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Finds the application a local process belongs to, by walking up its parents.
 *
 * A Claude Code session gives no window handle - only a pid. Which application
 * owns that pid is the difference between a session hosted inside Claude Desktop
 * and one running in a terminal, and it is the most the desktop can be asked to
 * bring forward: neither Claude Desktop nor Ghostty exposes its conversations or
 * tabs to the window server, so a specific one cannot be addressed.
 *
 * The walk reads the bundle id out of the application it finds rather than
 * matching names, so it works for whichever terminal the wearer actually uses.
 */

export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
}

export interface OwningApplication {
  readonly bundleId: string;
  readonly appPath: string;
}

export interface ResolveOwningApplicationOptions {
  readonly readProcess?: (pid: number) => Promise<ProcessInfo | null>;
  readonly readBundleId?: (appPath: string) => Promise<string | null>;
}

/** Guards against a broken or circular process table. */
const MAX_DEPTH = 12;

export const readProcessInfo = async (pid: number): Promise<ProcessInfo | null> => {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-o", "pid=,ppid=,comm=", "-p", String(pid)],
      { encoding: "utf8", timeout: 5_000, windowsHide: true });
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(stdout.trim());
    if (!match) return null;
    return { pid: Number(match[1]), ppid: Number(match[2]), command: match[3]!.trim() };
  } catch {
    return null;
  }
};

export const readBundleIdentifier = async (appPath: string): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync("/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIdentifier", `${appPath}/Contents/Info.plist`],
      { encoding: "utf8", timeout: 5_000, windowsHide: true });
    const bundleId = stdout.trim();
    return /^[A-Za-z0-9.-]+$/u.test(bundleId) ? bundleId : null;
  } catch {
    return null;
  }
};

/**
 * The `.app` a command lives in, or null.
 *
 * Bundles under Application Support are deliberately ignored: Claude Code ships
 * its CLI as a `claude.app` there, and it is not something the window server can
 * bring forward - stopping at it would resolve every desktop-hosted session to a
 * bundle that cannot be activated.
 */
function enclosingApplication(command: string): string | null {
  const marker = ".app/Contents/";
  const index = command.indexOf(marker);
  if (index < 0) return null;
  const appPath = command.slice(0, index + ".app".length);
  return appPath.includes("/Application Support/") ? null : appPath;
}

export async function resolveOwningApplication(
  pid: number,
  options: ResolveOwningApplicationOptions = {},
): Promise<OwningApplication | null> {
  const readProcess = options.readProcess ?? readProcessInfo;
  const readBundleId = options.readBundleId ?? readBundleIdentifier;

  const seen = new Set<number>();
  let current: number | null = pid;
  for (let depth = 0; depth < MAX_DEPTH && current !== null && current > 1; depth += 1) {
    if (seen.has(current)) return null;
    seen.add(current);
    const info: ProcessInfo | null = await readProcess(current);
    if (!info) return null;
    const appPath = enclosingApplication(info.command);
    if (appPath) {
      const bundleId = await readBundleId(appPath);
      if (bundleId) return { bundleId, appPath };
    }
    current = info.ppid;
  }
  return null;
}
