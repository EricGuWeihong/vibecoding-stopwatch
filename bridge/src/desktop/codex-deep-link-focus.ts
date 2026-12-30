import { spawn } from "node:child_process";
import { win32 } from "node:path";

import type { SessionState } from "../domain/session.ts";
import { ActiveWindowInput } from "../input/active-window-input.ts";
import { reportDesktopTiming, writeDesktopTiming, type DesktopTimingObserver } from "./desktop-timing.ts";
import type { DesktopFocusResult, DesktopSessionFocusAdapter } from "./session-focus.ts";
import { ClaudeDeepLinkFocusAdapter } from "./claude-deep-link-focus.ts";
import { windowsSystemExecutable } from "../runtime/windows-system-paths.ts";

/**
 * Brings the Codex desktop application to a specific conversation.
 *
 * `codex://threads/<threadId>` is the application's own link format - it is what
 * Codex writes to the clipboard for "copy link" and what its handoff templates
 * substitute - so this is a published entry point rather than a guessed scheme,
 * an inferred window title or a screen coordinate.
 */

export type DeepLinkOpener = (url: string) => Promise<void>;
export type DeepLinkProcessLauncher = (executable: string, args: readonly string[]) => Promise<void>;

/** Shared by the desktop's providers so a newer selection retires old callbacks. */
export interface DeepLinkNavigationState {
  generation: number;
}

export function windowsApplicationFocus(previous: string | null, current: string): DesktopFocusResult {
  // Dispatching a URL is not an acknowledgement from the target conversation.
  // The provider-checked observer proves only application-level focus, even if
  // the application reused its existing HWND. Never claim the exact conversation,
  // but do retain the verified application target for subsequent dictation.
  return { status: "app_focused", app: current };
}

const spawnProcess: DeepLinkProcessLauncher = async (executable, args) =>
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { stdio: "ignore", windowsHide: true });
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    if (win32.basename(executable).toLowerCase() === "rundll32.exe") {
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve();
      });
      return;
    }
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(`${executable} exited with ${code ?? "no code"}`));
    });
  });

export function createPlatformDeepLinkOpener(
  platform: NodeJS.Platform = process.platform,
  launch: DeepLinkProcessLauncher = spawnProcess,
): DeepLinkOpener {
  if (platform === "darwin") return async (url) => await launch("/usr/bin/open", [url]);
  if (platform === "win32") {
    // Named in full: a bare name is searched for in the current directory first.
    return async (url) => await launch(windowsSystemExecutable("rundll32.exe"), ["url.dll,FileProtocolHandler", url]);
  }
  return async () => { throw new Error(`Desktop deep links are unsupported on ${platform}`); };
}

export const spawnDeepLinkOpener: DeepLinkOpener = createPlatformDeepLinkOpener();

// The thread id is interpolated into a URL, so anything carrying path or query
// syntax is refused rather than escaped: a crafted id must not be able to reach
// a different route such as codex://settings/connections.
const BARE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export class CodexDeepLinkFocusAdapter implements DesktopSessionFocusAdapter {
  readonly provider = "codex" as const;
  readonly #open: DeepLinkOpener;
  readonly #afterOpen?: () => Promise<string | null>;
  readonly #beforeOpen?: () => Promise<string | null>;
  readonly #platform: NodeJS.Platform;
  readonly #navigation: DeepLinkNavigationState;
  readonly #onTiming?: DesktopTimingObserver;
  readonly #now: () => number;

  constructor(options: { readonly opener?: DeepLinkOpener;
                         readonly platform?: NodeJS.Platform;
                         readonly navigation?: DeepLinkNavigationState;
                         readonly beforeOpen?: () => Promise<string | null>;
                         readonly afterOpen?: () => Promise<string | null>;
                         readonly onTiming?: DesktopTimingObserver;
                         readonly now?: () => number } = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#open = options.opener ?? createPlatformDeepLinkOpener(this.#platform);
    this.#afterOpen = options.afterOpen;
    this.#beforeOpen = options.beforeOpen;
    this.#navigation = options.navigation ?? { generation: 0 };
    this.#onTiming = options.onTiming;
    this.#now = options.now ?? (() => performance.now());
  }

  #timing(stage: string, startedAt: number, outcome: "ok" | "failed" | "skipped"): void {
    reportDesktopTiming(this.#onTiming, { provider: this.provider, operation: "focus", stage,
      durationMs: this.#now() - startedAt, outcome });
  }

  async focus(session: SessionState): Promise<DesktopFocusResult> {
    const totalStartedAt = this.#now();
    const generation = ++this.#navigation.generation;
    const isCurrent = (): boolean => this.#navigation.generation === generation;
    const superseded = { status: "unsupported", reason: "Desktop focus was superseded by a newer selection." } as const;
    if (!BARE_IDENTIFIER.test(session.sessionId)) {
      this.#timing("total", totalStartedAt, "failed");
      return { status: "failed", reason: "Codex thread id is not a bare identifier." };
    }
    try {
      let stageStartedAt = this.#now();
      const previous = this.#platform === "win32" && this.#beforeOpen ? await this.#beforeOpen() : null;
      this.#timing("observe_before", stageStartedAt, "ok");
      if (!isCurrent()) {
        this.#timing("total", totalStartedAt, "skipped");
        return superseded;
      }
      stageStartedAt = this.#now();
      await this.#open(`codex://threads/${session.sessionId}`);
      this.#timing("dispatch", stageStartedAt, "ok");
      if (!isCurrent()) {
        this.#timing("total", totalStartedAt, "skipped");
        return superseded;
      }
      if (this.#afterOpen) {
        stageStartedAt = this.#now();
        const target = await this.#afterOpen();
        this.#timing("verify_window", stageStartedAt, target ? "ok" : "failed");
        if (!isCurrent()) {
          this.#timing("total", totalStartedAt, "skipped");
          return superseded;
        }
        if (!target) throw new Error("Windows could not verify the deep-linked Codex target.");
        const result = this.#platform === "win32"
          ? windowsApplicationFocus(previous, target) : { status: "app_focused", app: target };
        this.#timing("total", totalStartedAt, "ok");
        return result;
      }
    } catch (error) {
      if (!isCurrent()) {
        this.#timing("total", totalStartedAt, "skipped");
        return superseded;
      }
      this.#timing("total", totalStartedAt, "failed");
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : "Could not open the Codex thread deep link.",
      };
    }
    // A successful protocol dispatch is the same acknowledgement available on
    // macOS. Windows foreground verification is optional because the target app
    // may complete navigation after the protocol handler returns.
    this.#timing("total", totalStartedAt, "ok");
    return { status: "focused" };
  }
}

/**
 * The focus adapters that are verified on this platform.
 *
 * macOS retains its existing deep-link result. Windows can observe a newly
 * foregrounded application, but cannot acknowledge a conversation switch.
 * Ambiguous observations are refused instead of caching an old window token.
 */
export function defaultDesktopFocusAdapters(
  platform: NodeJS.Platform = process.platform,
  options: { readonly opener?: DeepLinkOpener;
             readonly input?: Pick<ActiveWindowInput, "frontmost"> &
               Partial<Pick<ActiveWindowInput, "activate" | "openUrl" | "focusClaudeSession">>;
             readonly onTiming?: DesktopTimingObserver } = {},
): readonly DesktopSessionFocusAdapter[] {
  if (platform !== "darwin" && platform !== "win32") return [];
  const windowsInput = platform === "win32" ? options.input ?? new ActiveWindowInput() : null;
  // Codex's Windows protocol registration is reliable through the native URL
  // handler. Claude uses the persistent helper to avoid spawning rundll32 for
  // every tap. Keeping these separate avoids the fast helper path silently
  // dropping Codex navigation on this Windows build.
  const codexOpener = options.opener ?? createPlatformDeepLinkOpener(platform);
  const claudeOpener = options.opener ?? (windowsInput?.openUrl
    ? async (url: string) => { await windowsInput.openUrl!(url); }
    : createPlatformDeepLinkOpener(platform));
  const navigation: DeepLinkNavigationState = { generation: 0 };
  const onTiming = options.onTiming ?? writeDesktopTiming;
  const observeCodexWindow = platform === "win32" && windowsInput
    ? async (): Promise<string | null> => {
        // The protocol handler returns before Electron finishes raising the
        // selected Codex window. Wait for a real provider window, retain its
        // exact HWND/PID token, then require it to remain stable briefly before
        // any later paste is allowed to use it.
        const raised = await windowsInput.frontmost("provider:codex", 10_000);
        await new Promise((resolve) => setTimeout(resolve, 400));
        return (await windowsInput.frontmost(raised.bundleId, 2_000)).bundleId;
      }
    : undefined;
  return [
    new CodexDeepLinkFocusAdapter({ opener: codexOpener, platform, navigation,
      onTiming,
      ...(observeCodexWindow ? { afterOpen: observeCodexWindow } : {}),
    }),
    new ClaudeDeepLinkFocusAdapter({
      opener: claudeOpener, platform, navigation,
      onTiming,
      windowsDesktopFocus: windowsInput?.focusClaudeSession
        ? async (sessionId) => (await windowsInput.focusClaudeSession!(sessionId)).bundleId
        : undefined,
    }),
  ];
}
