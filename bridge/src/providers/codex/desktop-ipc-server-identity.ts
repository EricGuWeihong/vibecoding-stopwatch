import { win32 } from "node:path";

/**
 * Decides whether the process serving the Codex Desktop IPC pipe is Codex.
 *
 * A named pipe belongs to whoever creates the name first. Without this check a
 * program started before Codex could create `codex-ipc` itself and receive the
 * Bridge's approval decisions, or feed it invented approval prompts. The server
 * process is therefore identified by Windows (GetNamedPipeServerProcessId) and
 * its executable must live in a Codex installation directory:
 *
 * - a packaged install under `%ProgramFiles%\WindowsApps\OpenAI.Codex...`,
 *   a directory ordinary users cannot write to; or
 * - a directory named explicitly in `VIBECODING_CODEX_DESKTOP_DIR`, for an
 *   installation kept somewhere else.
 *
 * This identifies the server at the moment of the check. It does not defend
 * against a process already running as the same user that can replace files in
 * a user-writable install directory - nothing on the same account can.
 */
type Environment = Readonly<Record<string, string | undefined>>;

const CODEX_DESKTOP_IMAGES = new Set(["codex.exe", "chatgpt.exe"]);
const CODEX_PACKAGE_DIRECTORY = /^openai\.(?:codex|chatgpt)[a-z0-9.-]*_[a-z0-9._~-]+$/u;

export const CODEX_DESKTOP_DIR_VARIABLE = "VIBECODING_CODEX_DESKTOP_DIR";

function normalised(path: string): string {
  return win32.normalize(path).replace(/[\\]+$/u, "").toLowerCase();
}

function isInside(directory: string, path: string): boolean {
  const base = normalised(directory);
  const candidate = normalised(path);
  return candidate.startsWith(`${base}\\`);
}

export function isTrustedCodexDesktopImage(image: string, environment: Environment = process.env): boolean {
  if (!win32.isAbsolute(image) || /[\x00-\x1f]/u.test(image) || image.includes("..")) return false;
  if (!CODEX_DESKTOP_IMAGES.has(win32.basename(image).toLowerCase())) return false;
  const explicit = environment[CODEX_DESKTOP_DIR_VARIABLE]?.trim();
  if (explicit && win32.isAbsolute(explicit) && isInside(explicit, image)) return true;
  const programFiles = environment.ProgramW6432 ?? environment.ProgramFiles ?? "C:\\Program Files";
  const windowsApps = win32.join(programFiles, "WindowsApps");
  if (!isInside(windowsApps, image)) return false;
  const packageDirectory = normalised(image).slice(normalised(windowsApps).length + 1).split("\\")[0] ?? "";
  return CODEX_PACKAGE_DIRECTORY.test(packageDirectory);
}

/**
 * Builds the check a Desktop IPC client runs before it connects. `serverImage`
 * asks Windows which executable serves the pipe; any failure to find out is a
 * refusal, never a reason to connect anyway.
 */
export function createCodexDesktopServerVerifier(
  serverImage: (pipeName: string) => Promise<string>,
  environment: Environment = process.env,
): (pipeName: string) => Promise<void> {
  return async (pipeName) => {
    let image: string;
    try {
      image = await serverImage(pipeName);
    } catch {
      throw new Error("Codex Desktop IPC server identity is unavailable");
    }
    if (!isTrustedCodexDesktopImage(image, environment)) {
      throw new Error("Codex Desktop IPC pipe is not served from a Codex installation directory");
    }
  };
}
