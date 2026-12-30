import type { SessionState } from "../domain/session.ts";
import { ActiveWindowInput, ActiveWindowInputError } from "../input/active-window-input.ts";
import { PROVIDER_BUNDLE_IDS } from "../input/active-window-adapter.ts";
import { resolveOwningApplication, type OwningApplication } from "./owning-application.ts";
import type { DesktopFocusResult, DesktopSessionFocusAdapter } from "./session-focus.ts";

/**
 * Brings the application hosting a Claude Code session to the front.
 *
 * This deliberately stops short of the conversation. Claude Desktop stores the
 * mapping from a CLI session to the conversation it hosts, but publishes no
 * entry point that addresses one: `claude://code/<id>` accepts only cloud
 * `cse_`/`session_` ids and refuses a local one outright, and no terminal
 * exposes its tabs to the window server either. So the application is raised and
 * the outcome says so, rather than claiming a switch that did not happen.
 */

export interface ClaudeAppFocusAdapterOptions {
  readonly resolveOwner?: (pid: number) => Promise<OwningApplication | null>;
  readonly activate?: (bundleId: string) => Promise<void>;
}

export class ClaudeAppFocusAdapter implements DesktopSessionFocusAdapter {
  readonly provider = "claude" as const;
  readonly #resolveOwner: (pid: number) => Promise<OwningApplication | null>;
  readonly #activate: (bundleId: string) => Promise<void>;

  constructor(options: ClaudeAppFocusAdapterOptions = {}) {
    this.#resolveOwner = options.resolveOwner ?? ((pid) => resolveOwningApplication(pid));
    this.#activate = options.activate ?? (async (bundleId) => {
      await new ActiveWindowInput().activate(bundleId);
    });
  }

  /**
   * Raises one bundle id, mapping "the app is not running" to `unsupported`:
   * nothing failed, there is simply nothing to come forward, and the helper
   * reports that rather than launching the application behind the wearer.
   */
  async #raise(bundleId: string): Promise<DesktopFocusResult> {
    try {
      await this.#activate(bundleId);
    } catch (error) {
      if (error instanceof ActiveWindowInputError && error.code === "application_not_running") {
        return { status: "unsupported", reason: error.hint };
      }
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : "The application refused to come forward.",
      };
    }
    return { status: "app_focused", app: bundleId };
  }

  async focus(session: SessionState): Promise<DesktopFocusResult> {
    // `claude agents --json` publishes a pid for an interactive session only.
    // A background agent is still hosted by Claude Desktop, but exposes no
    // process of its own and no field linking it to its parent, so there is no
    // tree to walk. Raising the application is the same outcome an interactive
    // session already gets, and `app_focused` keeps saying that the
    // conversation itself was not switched.
    if (!Number.isInteger(session.localPid) || Number(session.localPid) <= 0) {
      return this.#raise(PROVIDER_BUNDLE_IDS.claude);
    }
    const owner = await this.#resolveOwner(Number(session.localPid));
    if (!owner) {
      // A pid that resolves to nothing is not evidence of Claude Desktop: the
      // session may be in a terminal. Guessing the application here would
      // raise the wrong window, so this stays unsupported.
      return {
        status: "unsupported",
        reason: "No application could be resolved from the session's process tree.",
      };
    }
    return this.#raise(owner.bundleId);
  }
}
