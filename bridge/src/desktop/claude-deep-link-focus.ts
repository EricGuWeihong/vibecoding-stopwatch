import type { SessionState } from "../domain/session.ts";
import { createPlatformDeepLinkOpener, windowsApplicationFocus, type DeepLinkOpener,
  type DeepLinkNavigationState } from "./codex-deep-link-focus.ts";
import { ClaudeAppFocusAdapter } from "./claude-app-focus.ts";
import { reportDesktopTiming, type DesktopTimingObserver } from "./desktop-timing.ts";
import type { DesktopFocusResult, DesktopSessionFocusAdapter } from "./session-focus.ts";

/**
 * Opens the Claude Desktop conversation a session belongs to.
 *
 * Claude Desktop publishes two entry points of its own, and each accepts exactly
 * one id shape - the application validates them with these patterns, so anything
 * else is refused here rather than handed over and hoped for:
 *
 *   claude://resume?session=<uuid>            a Claude Code CLI session
 *   claude://code/continue?session=local_<id> a conversation that has no CLI session
 *
 * The first is what `claude agents --json` reports as `sessionId`; the desktop
 * application resolves it to the conversation hosting that CLI session, which is
 * the switch an app-level activation could never make. When a session matches
 * neither shape the app-level adapter still raises the application, so a task is
 * never inert.
 */

const CLI_SESSION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const DESKTOP_SESSION_ID = /^local_[A-Za-z0-9-]{1,64}$/u;

export interface ClaudeDeepLinkFocusAdapterOptions {
  readonly opener?: DeepLinkOpener;
  readonly fallback?: DesktopSessionFocusAdapter;
  readonly platform?: NodeJS.Platform;
  readonly navigation?: DeepLinkNavigationState;
  /** Snapshot before dispatch, kept local to this navigation generation. */
  readonly beforeOpen?: () => Promise<string | null>;
  /** Observes the provider application, not proof of a conversation switch. */
  readonly afterOpen?: () => Promise<string | null>;
  /** Exact Windows Desktop navigation by Claude's local session id. */
  readonly windowsDesktopFocus?: (sessionId: string) => Promise<string>;
  readonly onTiming?: DesktopTimingObserver;
  readonly now?: () => number;
}

export class ClaudeDeepLinkFocusAdapter implements DesktopSessionFocusAdapter {
  readonly provider = "claude" as const;
  readonly #open: DeepLinkOpener;
  readonly #fallback: DesktopSessionFocusAdapter;
  readonly #afterOpen?: () => Promise<string | null>;
  readonly #beforeOpen?: () => Promise<string | null>;
  readonly #platform: NodeJS.Platform;
  readonly #navigation: DeepLinkNavigationState;
  readonly #windowsDesktopFocus?: (sessionId: string) => Promise<string>;
  readonly #onTiming?: DesktopTimingObserver;
  readonly #now: () => number;

  constructor(options: ClaudeDeepLinkFocusAdapterOptions = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#open = options.opener ?? createPlatformDeepLinkOpener(this.#platform);
    this.#fallback = options.fallback ?? (this.#platform === "win32" ? {
      provider: "claude",
      async focus(): Promise<DesktopFocusResult> {
        return { status: "unsupported", reason: "Claude application-only focus is not available on Windows." };
      },
    } : new ClaudeAppFocusAdapter());
    this.#afterOpen = options.afterOpen;
    this.#beforeOpen = options.beforeOpen;
    this.#navigation = options.navigation ?? { generation: 0 };
    this.#windowsDesktopFocus = options.windowsDesktopFocus;
    this.#onTiming = options.onTiming;
    this.#now = options.now ?? (() => performance.now());
  }

  #timing(stage: string, startedAt: number, outcome: "ok" | "failed" | "skipped"): void {
    reportDesktopTiming(this.#onTiming, { provider: this.provider, operation: "focus", stage,
      durationMs: this.#now() - startedAt, outcome });
  }

  #url(sessionId: string): string | null {
    if (CLI_SESSION_ID.test(sessionId)) {
      return `claude://resume?session=${sessionId}`;
    }
    if (DESKTOP_SESSION_ID.test(sessionId)) {
      return `claude://code/continue?session=${sessionId}`;
    }
    return null;
  }

  async focus(session: SessionState): Promise<DesktopFocusResult> {
    const totalStartedAt = this.#now();
    const generation = ++this.#navigation.generation;
    const isCurrent = (): boolean => this.#navigation.generation === generation;
    const superseded = { status: "unsupported", reason: "Desktop focus was superseded by a newer selection." } as const;
    const fallback = async (): Promise<DesktopFocusResult> => {
      const startedAt = this.#now();
      const result = await this.#fallback.focus(session);
      this.#timing("fallback", startedAt, result.status === "failed" ? "failed" : "ok");
      if (!isCurrent()) return superseded;
      if (this.#platform === "win32" && result.status === "focused") {
        return { status: "unsupported", reason: "Windows fallback did not verify the selected conversation." };
      }
      return result;
    };
    if (this.#platform === "win32" && DESKTOP_SESSION_ID.test(session.sessionId) &&
        this.#windowsDesktopFocus) {
      const stageStartedAt = this.#now();
      try {
        const app = await this.#windowsDesktopFocus(session.sessionId);
        this.#timing("windows_task_focus", stageStartedAt, "ok");
        if (!isCurrent()) {
          this.#timing("total", totalStartedAt, "skipped");
          return superseded;
        }
        this.#timing("total", totalStartedAt, "ok");
        return { status: "app_focused", app };
      } catch (error) {
        if (!isCurrent()) {
          this.#timing("total", totalStartedAt, "skipped");
          return superseded;
        }
        this.#timing("windows_task_focus", stageStartedAt, "failed");
        this.#timing("total", totalStartedAt, "failed");
        return {
          status: "failed",
          reason: error instanceof Error ? error.message : "Windows could not switch the Claude Desktop task.",
        };
      }
    }
    const url = this.#url(session.sessionId);
    if (!url) {
      const result = await fallback();
      this.#timing("total", totalStartedAt, result.status === "failed" ? "failed" : "ok");
      return result;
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
      await this.#open(url);
      this.#timing("dispatch", stageStartedAt, "ok");
      if (!isCurrent()) {
        this.#timing("total", totalStartedAt, "skipped");
        return superseded;
      }
      if (this.#afterOpen) {
        stageStartedAt = this.#now();
        const app = await this.#afterOpen();
        this.#timing("verify_window", stageStartedAt, app ? "ok" : "failed");
        if (!isCurrent()) {
          this.#timing("total", totalStartedAt, "skipped");
          return superseded;
        }
        if (!app) throw new Error("Windows could not verify the deep-linked Claude target.");
        const result = this.#platform === "win32"
          ? windowsApplicationFocus(previous, app) : { status: "app_focused", app };
        this.#timing("total", totalStartedAt, "ok");
        return result;
      }
    } catch (error) {
      if (!isCurrent()) return superseded;
      // The link is the only way to reach the conversation, but raising the
      // application is still better than leaving the tap with no effect.
      const raised = await fallback();
      if (!isCurrent()) {
        this.#timing("total", totalStartedAt, "skipped");
        return superseded;
      }
      if (raised.status !== "unsupported") {
        this.#timing("total", totalStartedAt, raised.status === "failed" ? "failed" : "ok");
        return raised;
      }
      this.#timing("total", totalStartedAt, "failed");
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : "Claude Desktop refused the session link.",
      };
    }
    // The Desktop protocol validates the local/CLI session id and performs the
    // conversation navigation asynchronously. Do not turn a successful dispatch
    // into a false failure merely because Windows did not grant foreground focus.
    this.#timing("total", totalStartedAt, "ok");
    return { status: "focused" };
  }
}
