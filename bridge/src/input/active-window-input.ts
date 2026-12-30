import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { windowsPythonLauncher } from "../runtime/windows-system-paths.ts";
import { sanitizeDictationText } from "../voice/dictation-text.ts";

/**
 * Delivers reviewed dictation into the window that currently has focus, via the
 * signed macOS helper. This is the one delivery path that behaves the same on
 * every machine: it needs no provider API, so it reaches Claude Desktop, a
 * `claude` session in a terminal and any editor identically.
 */

export interface ActiveWindowTarget {
  readonly app: string;
  readonly bundleId: string;
}

export interface ActiveWindowPasteResult extends ActiveWindowTarget {
  readonly characters: number;
  /**
   * Whether the text was read back out of the focused field after pasting.
   * `undefined` means the application does not expose its text to the
   * Accessibility API - the paste may well have worked, so this must not be
   * shown as a failure, only as "unconfirmed".
   */
  readonly verified?: boolean;
  /**
   * Whether an editable field was focused before the keystroke. Distinct from
   * `verified`: that one says the application would not show the result, this
   * one says the paste had nowhere to land, which is the difference between an
   * unconfirmed success and a silent no-op reported as success.
   */
  readonly editableFocused?: boolean;
  /** Accessibility role of whatever the application had focused, for diagnosis. */
  readonly focusedRole?: string;
}

/** Actionable failure: `hint` is written for the Watch screen, not for a log. */
export class ActiveWindowInputError extends Error {
  readonly code: string;
  readonly hint: string;

  constructor(code: string, hint: string) {
    super(`${code}: ${hint}`);
    this.name = "ActiveWindowInputError";
    this.code = code;
    this.hint = hint;
  }
}

export interface HelperInvocation {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export type HelperRunner = (
  executable: string,
  args: readonly string[],
  stdin: string | null,
  timeoutMs: number,
) => Promise<HelperInvocation>;

export function defaultInputHelperPath(home: string = homedir()): string {
  return join(home, "Library", "Application Support", "VibeCoding",
    "VibeCodingInputHelper.app", "Contents", "MacOS", "VibeCodingInputHelper");
}

export function defaultInputHelperCommand(
  platformName: NodeJS.Platform = process.platform,
  home: string = homedir(),
): { readonly executable: string; readonly args: readonly string[] } {
  if (platformName === "win32") {
    return {
      // Resolved to an absolute path: a bare `py.exe` would be looked for in
      // the current directory before anywhere else.
      executable: windowsPythonLauncher(),
      args: ["-3", fileURLToPath(new URL("../../native/windows/VibeCodingInputHelper.py", import.meta.url))],
    };
  }
  return { executable: defaultInputHelperPath(home), args: [] };
}

export const spawnInputHelper: HelperRunner = async (executable, args, stdin, timeoutMs) =>
  await new Promise<HelperInvocation>((resolve, reject) => {
    const child = spawn(executable, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: HelperInvocation): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new ActiveWindowInputError("helper_timeout",
        "The input helper did not respond. Retry, and check it is installed."));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error.code === "ENOENT"
        ? new ActiveWindowInputError("helper_missing",
            "The input helper is not installed. Run bridge/native/macos/build-input-helper.sh.")
        : error);
    });
    child.once("close", (code) => finish({ stdout, stderr, exitCode: code }));

    // The transcript goes over stdin so it never appears in argv or a process listing.
    if (stdin === null) child.stdin.end();
    else child.stdin.end(stdin, "utf8");
  });

interface PendingHelperRequest {
  readonly resolve: (value: HelperInvocation) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Reuses one Python interpreter for the lifetime of the Bridge. Corporate
 * endpoint protection can spend several seconds inspecting every new Python
 * process; keeping the checked-in helper alive removes that cost from each tap.
 */
class PersistentWindowsInputHelper {
  readonly #executable: string;
  readonly #helperArgs: readonly string[];
  #child: ChildProcessWithoutNullStreams | null = null;
  #nextId = 1;
  #stdout = "";
  #pending = new Map<number, PendingHelperRequest>();
  #warming: Promise<void> | null = null;

  constructor(executable: string, helperArgs: readonly string[]) {
    this.#executable = executable;
    this.#helperArgs = helperArgs;
  }

  #rejectAll(error: Error): void {
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.#pending.clear();
  }

  #stop(error?: Error): void {
    const child = this.#child;
    this.#child = null;
    this.#stdout = "";
    if (child && !child.killed) child.kill("SIGKILL");
    if (error) this.#rejectAll(error);
  }

  #handleLine(line: string): void {
    let response: unknown;
    try { response = JSON.parse(line); } catch {
      this.#stop(new ActiveWindowInputError("helper_unreadable",
        "The Windows input helper returned an unreadable result. Restart the Bridge and retry."));
      return;
    }
    if (!response || typeof response !== "object" || Array.isArray(response)) return;
    const record = response as Record<string, unknown>;
    if (!Number.isSafeInteger(record.id)) return;
    const id = record.id as number;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (typeof record.stdout !== "string" || typeof record.stderr !== "string" ||
        typeof record.exitCode !== "number") {
      pending.reject(new ActiveWindowInputError("helper_unreadable",
        "The Windows input helper returned an unreadable result. Restart the Bridge and retry."));
      return;
    }
    pending.resolve({ stdout: record.stdout, stderr: record.stderr, exitCode: record.exitCode });
  }

  #start(): ChildProcessWithoutNullStreams {
    if (this.#child) return this.#child;
    const child = spawn(this.#executable, [...this.#helperArgs, "serve"], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.#stdout += chunk;
      if (Buffer.byteLength(this.#stdout, "utf8") > 65_536) {
        this.#stop(new ActiveWindowInputError("helper_unreadable",
          "The Windows input helper returned too much data. Restart the Bridge and retry."));
        return;
      }
      for (;;) {
        const newline = this.#stdout.indexOf("\n");
        if (newline < 0) break;
        const line = this.#stdout.slice(0, newline).trim();
        this.#stdout = this.#stdout.slice(newline + 1);
        if (line) this.#handleLine(line);
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      this.#stop(error.code === "ENOENT"
        ? new ActiveWindowInputError("helper_missing",
            "The Windows input helper is not installed. Install Python 3 and restart the Bridge.")
        : error);
    });
    child.once("close", () => {
      if (this.#child === child) {
        this.#child = null;
        this.#rejectAll(new ActiveWindowInputError("helper_failed",
          "The Windows input helper stopped. Retry the action."));
      }
    });
    // The Bridge has its own listener keeping it alive. Short diagnostic tools
    // can still exit; closing their pipe makes the helper's server loop stop.
    child.unref();
    (child.stdin as NodeJS.WritableStream & { unref?: () => void }).unref?.();
    (child.stdout as NodeJS.ReadableStream & { unref?: () => void }).unref?.();
    (child.stderr as NodeJS.ReadableStream & { unref?: () => void }).unref?.();
    return child;
  }

  async run(args: readonly string[], stdin: string | null, timeoutMs: number): Promise<HelperInvocation> {
    const id = this.#nextId++;
    const child = this.#start();
    return await new Promise<HelperInvocation>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#stop();
        reject(new ActiveWindowInputError("helper_timeout",
          "The input helper did not respond. Retry, and check it is installed."));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, args, stdin })}\n`, "utf8", (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
        this.#stop();
      });
    });
  }

  warm(timeoutMs: number): void {
    if (this.#warming) return;
    this.#warming = this.run(["check"], null, timeoutMs).then(() => undefined, () => undefined);
  }
}

const persistentWindowsHelpers = new Map<string, PersistentWindowsInputHelper>();

function persistentWindowsHelper(executable: string, helperArgs: readonly string[]): PersistentWindowsInputHelper {
  const key = JSON.stringify([executable, ...helperArgs]);
  let helper = persistentWindowsHelpers.get(key);
  if (!helper) {
    helper = new PersistentWindowsInputHelper(executable, helperArgs);
    persistentWindowsHelpers.set(key, helper);
  }
  return helper;
}

/**
 * The helper reports failures as one JSON object on stderr. Anything else means
 * it died before it could, so the raw text is preserved rather than replaced by
 * a generic message that would hide the cause.
 */
function helperFailure(invocation: HelperInvocation): ActiveWindowInputError {
  const raw = invocation.stderr.trim();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.error === "string" && typeof parsed.hint === "string") {
      return new ActiveWindowInputError(parsed.error, parsed.hint);
    }
  } catch { /* not the helper's structured failure */ }
  return new ActiveWindowInputError("helper_failed",
    raw.length > 0 ? raw.slice(0, 200) : `The input helper exited with ${invocation.exitCode ?? "no code"}.`);
}

function parseSuccess(invocation: HelperInvocation): Record<string, unknown> {
  if (invocation.exitCode !== 0) throw helperFailure(invocation);
  if (Buffer.byteLength(invocation.stdout, "utf8") === 0 ||
      Buffer.byteLength(invocation.stdout, "utf8") > 4_096) {
    throw new ActiveWindowInputError("helper_unreadable",
      "The input helper returned an unreadable result. Rebuild it and retry.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(invocation.stdout.trim()); } catch {
    throw new ActiveWindowInputError("helper_unreadable",
      "The input helper returned an unreadable result. Rebuild it and retry.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ActiveWindowInputError("helper_unreadable",
      "The input helper returned an unreadable result. Rebuild it and retry.");
  }
  return parsed as Record<string, unknown>;
}

function readTarget(record: Record<string, unknown>): ActiveWindowTarget {
  const app = typeof record.app === "string" ? record.app : "";
  const bundleId = typeof record.bundleId === "string" ? record.bundleId : "";
  if (!app && !bundleId) {
    throw new ActiveWindowInputError("no_frontmost_application",
      "No application currently holds focus. Click into the target window and retry.");
  }
  if (!app || !bundleId || app.length > 256 || bundleId.length > 256 || /[\x00\r\n]/u.test(app + bundleId)) {
    throw new ActiveWindowInputError("helper_unreadable",
      "The input helper returned an invalid target identity. Rebuild it and retry.");
  }
  return { app, bundleId };
}

function exactWindowsTarget(value: string | undefined): boolean {
  return Boolean(value && /^win32-window:[1-9][0-9]*:[1-9][0-9]*:[A-Za-z0-9._ -]{1,128}$/u.test(value));
}

function requireExpectedTarget(expected: string | undefined, actual: ActiveWindowTarget): void {
  if (exactWindowsTarget(expected) && actual.bundleId !== expected) {
    throw new ActiveWindowInputError("focus_changed",
      "The foreground window changed from the exact selected target. Select the task again.");
  }
}

export interface ActiveWindowInputOptions {
  readonly executable?: string;
  readonly helperArgs?: readonly string[];
  readonly runner?: HelperRunner;
  readonly timeoutMs?: number;
}

export class ActiveWindowInput {
  readonly #executable: string;
  readonly #runner: HelperRunner;
  readonly #timeoutMs: number;
  readonly #helperArgs: readonly string[];
  readonly #persistent?: PersistentWindowsInputHelper;

  constructor(options: ActiveWindowInputOptions = {}) {
    const configured = process.env.VIBECODING_INPUT_HELPER?.trim();
    const command = defaultInputHelperCommand();
    this.#executable = options.executable ?? configured ?? command.executable;
    this.#helperArgs = options.helperArgs ?? (options.executable || configured ? [] : command.args);
    this.#runner = options.runner ?? spawnInputHelper;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    if (!options.runner && process.platform === "win32" && !options.executable && !configured) {
      this.#persistent = persistentWindowsHelper(this.#executable, this.#helperArgs);
      this.#persistent.warm(this.#timeoutMs);
    }
  }

  #run(args: readonly string[], stdin: string | null): Promise<HelperInvocation> {
    if (this.#persistent) return this.#persistent.run(args, stdin, this.#timeoutMs);
    return this.#runner(this.#executable, [...this.#helperArgs, ...args], stdin, this.#timeoutMs);
  }

  /** Which window a Send would land in, so the Watch can show it before committing. */
  async frontmost(expectedBundleId?: string, waitMs?: number): Promise<ActiveWindowTarget> {
    if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 10_000)) {
      throw new ActiveWindowInputError("invalid_timeout", "The foreground wait timeout is invalid.");
    }
    const target = readTarget(parseSuccess(await this.#run(
      expectedBundleId ? ["frontmost", expectedBundleId, ...(waitMs === undefined ? [] : [String(waitMs)])]
                       : ["frontmost"], null)));
    requireExpectedTarget(expectedBundleId, target);
    return target;
  }

  /**
   * Brings a running application forward so a following paste lands in it.
   * Refuses rather than launching: starting an application the wearer did not
   * open is a much larger action than delivering a sentence into one.
   */
  async activate(bundleId: string): Promise<ActiveWindowTarget> {
    if (bundleId.length === 0) {
      throw new ActiveWindowInputError("missing_bundle_id", "No application was chosen to receive the text.");
    }
    const target = readTarget(parseSuccess(await this.#run(["activate", bundleId], null)));
    requireExpectedTarget(bundleId, target);
    return target;
  }

  /** Dispatches a validated provider deep link through the persistent Windows helper. */
  async openUrl(url: string): Promise<void> {
    parseSuccess(await this.#run(["open-url", url], null));
  }

  /**
   * The executable serving a Windows named pipe, as an absolute path.
   *
   * A pipe name does not identify who is listening on it, so a caller about to
   * talk to another application's pipe asks this first. Windows only.
   */
  async pipeServerImage(pipeName: string): Promise<string> {
    if (!/^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,128}$/u.test(pipeName)) {
      throw new ActiveWindowInputError("invalid_pipe", "The pipe name is invalid.");
    }
    const record = parseSuccess(await this.#run(["pipe-server-image", pipeName], null));
    if (typeof record.image !== "string" || record.image.length === 0 || record.image.length > 1_024 ||
        /[\x00-\x1f]/u.test(record.image)) {
      throw new ActiveWindowInputError("helper_unreadable",
        "The input helper returned an invalid pipe server identity.");
    }
    return record.image;
  }

  /** Switches Claude Desktop by its own local session id through Windows UIA. */
  async focusClaudeSession(sessionId: string): Promise<ActiveWindowTarget> {
    if (!/^local_[A-Za-z0-9-]{1,64}$/u.test(sessionId)) {
      throw new ActiveWindowInputError("invalid_session", "The Claude Desktop task id is invalid.");
    }
    return readTarget(parseSuccess(await this.#run(["focus-claude-session", sessionId], null)));
  }

  /** Empties the focused field. Destructive: it removes everything, not only the dictation. */
  async clear(expectedBundleId?: string): Promise<ActiveWindowTarget> {
    const target = readTarget(parseSuccess(await this.#run(
      expectedBundleId ? ["clear", expectedBundleId] : ["clear"], null)));
    requireExpectedTarget(expectedBundleId, target);
    return target;
  }

  /**
   * Removes exactly `count` editable units backwards from the caret.
   *
   * Used instead of `clear()` when the Bridge knows how much it just inserted:
   * emptying the field also discards whatever the wearer had typed around the
   * dictation, which makes a retry cost them their draft. The bound mirrors the
   * helper's own so a bad count fails here rather than becoming a stream of
   * deletions on the desktop.
   */
  async backspace(count: number, expectedBundleId?: string): Promise<ActiveWindowTarget> {
    if (!Number.isInteger(count) || count <= 0 || count > 4_000) {
      throw new ActiveWindowInputError("invalid_count",
        "The number of characters to remove is out of range.");
    }
    const args = expectedBundleId ? ["backspace", String(count), expectedBundleId]
                                  : ["backspace", String(count)];
    const target = readTarget(parseSuccess(await this.#run(args, null)));
    requireExpectedTarget(expectedBundleId, target);
    return target;
  }

  /** Presses Return in the focused field, submitting whatever it holds. */
  async submit(expectedBundleId?: string): Promise<ActiveWindowTarget> {
    const target = readTarget(parseSuccess(await this.#run(
      expectedBundleId ? ["enter", expectedBundleId] : ["enter"], null)));
    requireExpectedTarget(expectedBundleId, target);
    return target;
  }

  async accessibilityGranted(): Promise<boolean> {
    const record = parseSuccess(await this.#run(["check"], null));
    return record.trusted === true;
  }

  /**
   * Success means the paste keystroke was delivered to `expectedBundleId`, not
   * that the application accepted it - nothing here can observe another app's
   * text field. Pass the bundle id the Watch showed so a focus change between
   * review and Send is refused rather than delivered to the wrong window.
   */
  async paste(rawText: string, expectedBundleId?: string): Promise<ActiveWindowPasteResult> {
    // Every paste passes through here, whichever adapter asked for it, so this
    // is where control characters and line breaks are guaranteed to be gone.
    const text = sanitizeDictationText(rawText);
    if (text.length === 0) {
      throw new ActiveWindowInputError("input_empty", "There is no text to send.");
    }
    const args = expectedBundleId ? ["paste", expectedBundleId] : ["paste"];
    const record = parseSuccess(await this.#run(args, text));
    const target = readTarget(record);
    requireExpectedTarget(expectedBundleId, target);
    return {
      ...target,
      characters: typeof record.characters === "number" ? record.characters : text.length,
      ...(typeof record.verified === "boolean" ? { verified: record.verified } : {}),
      ...(typeof record.editableFocused === "boolean" ? { editableFocused: record.editableFocused } : {}),
      ...(typeof record.focusedRole === "string" && record.focusedRole.length <= 64
        ? { focusedRole: record.focusedRole } : {}),
    };
  }
}
