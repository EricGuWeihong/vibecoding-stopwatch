import { VoiceFailure, type VoiceErrorCode } from "../voice/voice-failure.ts";
import type { VoiceDeliveryContext, VoicePromptAdapter } from "../voice/wifi-voice-session.ts";
import { reportDesktopTiming, type DesktopTimingObserver } from "../desktop/desktop-timing.ts";
import { ActiveWindowInput, ActiveWindowInputError } from "./active-window-input.ts";
import { sanitizeDictationText } from "../voice/dictation-text.ts";

/**
 * Delivers reviewed dictation into the focused window, as a prompt adapter so it
 * reuses the router's existing safety machinery unchanged: controller lease,
 * one-attempt-only submission, and the target-consistency check that stops a
 * second Send from going somewhere the first did not.
 *
 * The `sessionId` slot carries the target window's bundle id. That keeps the
 * wire shape identical to a session target, so no protocol field had to be added
 * to reach a Watch that is already flashed.
 */
/**
 * Which desktop application each provider means.
 *
 * The Watch chooses a provider, not a window: picking Codex must reach Codex even
 * when the cursor was left in a browser. Resolving the name here keeps macOS
 * bundle ids on the desktop side, where they can change without reflashing.
 */
export const PROVIDER_BUNDLE_IDS: Readonly<Record<string, string>> = {
  codex: "com.openai.codex",
  claude: "com.anthropic.claudefordesktop",
};

/**
 * Applications whose focused field is a command line.
 *
 * Text pasted there is one Return away from being executed, and the Watch
 * cannot show whether the prompt in front is an agent or a shell. They are
 * refused whenever the destination is merely "whatever has focus" or an
 * identifier the Watch supplied. macOS bundle ids and Windows image names,
 * compared case-insensitively.
 */
const TERMINAL_APPLICATIONS: readonly RegExp[] = [
  /^com\.apple\.terminal$/u, /^com\.googlecode\.iterm2$/u, /^dev\.warp\./u, /^(?:org|io)\.alacritty$/u,
  /^net\.kovidgoyal\.kitty$/u, /^com\.github\.wez\.wezterm$/u, /^org\.wezfurlong\.wezterm$/u,
  /^com\.mitchellh\.ghostty$/u, /^co\.zeit\.hyper$/u, /^org\.tabby$/u, /^com\.raphaelamorim\.rio$/u,
  /^(?:windowsterminal|wt|cmd|powershell|pwsh|conhost|openconsole|wezterm-gui|alacritty|mintty|kitty|warp|hyper|tabby)\.exe$/u,
];

/** The application part of a helper target: a bundle id, or the image of a Windows window token. */
export function applicationOfTarget(target: string): string {
  const exact = /^win32-window:[1-9][0-9]*:[1-9][0-9]*:(.+)$/u.exec(target);
  return exact ? exact[1]! : target;
}

export function isTerminalApplication(target: string): boolean {
  const application = applicationOfTarget(target).toLowerCase();
  return TERMINAL_APPLICATIONS.some((pattern) => pattern.test(application));
}

const HELPER_CODE_TO_VOICE_CODE: Readonly<Record<string, VoiceErrorCode>> = {
  focus_changed: "window_focus_changed",
  accessibility_denied: "window_input_denied",
  helper_missing: "window_helper_missing",
  helper_timeout: "window_helper_missing",
  no_frontmost_application: "window_focus_changed",
  application_not_running: "window_app_not_running",
  activation_refused: "window_app_not_running",
  missing_bundle_id: "window_focus_changed",
  target_not_allowed: "target_not_writable",
};

/**
 * How many Delete keypresses undo a delivered string.
 *
 * Grapheme clusters, not code units or code points: one press removes what the
 * reader sees as a character, so counting UTF-16 units would leave half of every
 * emoji behind and counting code points would leave the pieces of a combined one.
 */
function measureDelivery(text: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let count = 0;
  for (const _ of segmenter.segment(text)) count += 1;
  return count;
}

export interface LastDelivery {
  readonly bundleId: string;
  readonly graphemes: number;
  readonly voiceSessionId?: string;
  readonly target?: VoiceDeliveryContext["target"];
}

export const lastDeliveryTest = { measure: measureDelivery };

export interface ActiveWindowDeliveryEvent {
  /** What the helper calls the target. On Windows this is the window title: never log it. */
  readonly app: string;
  /** Bundle id or executable name of the receiving application; safe to log. */
  readonly application: string;
  readonly verified: boolean | null;
  readonly editableFocused: boolean | null;
  readonly focusedRole: string | null;
}

export class ActiveWindowPromptAdapter implements VoicePromptAdapter {
  readonly provider = "window" as const;
  /** No provider session is resumed, so there is no observed-session question. */
  readonly canResumeObserved = true;
  readonly #input: ActiveWindowInput;
  readonly #onDelivery?: (event: ActiveWindowDeliveryEvent) => void;

  readonly #resolveApplication?: (provider: string) => string | null;
  readonly #isConversationFocused?: (provider: string, conversationId: string) => boolean;
  readonly #onDelivered?: (delivery: LastDelivery) => void;
  readonly #activateBeforePaste: boolean;
  readonly #onTiming?: DesktopTimingObserver;
  readonly #now: () => number;

  constructor(options: {
    readonly input?: ActiveWindowInput;
    readonly onDelivery?: (event: ActiveWindowDeliveryEvent) => void;
    /**
     * The application a focus command actually raised for this provider, if any.
     * A Claude session running in a terminal is hosted by the terminal, so the
     * provider name alone would address Claude Desktop and paste into a window
     * the wearer is not looking at - the one the focus just moved away from.
     */
    readonly resolveApplication?: (provider: string) => string | null;
    /** Confirms the exact Watch-selected conversation was focused before input. */
    readonly isConversationFocused?: (provider: string, conversationId: string) => boolean;
    /** Windows already raises the exact target during recording; paste itself rechecks focus. */
    readonly activateBeforePaste?: boolean;
    /** Records what was inserted, so Reset can remove exactly that much. */
    readonly onDelivered?: (delivery: LastDelivery) => void;
    readonly onTiming?: DesktopTimingObserver;
    readonly now?: () => number;
  } = {}) {
    this.#input = options.input ?? new ActiveWindowInput();
    this.#onDelivery = options.onDelivery;
    this.#resolveApplication = options.resolveApplication;
    this.#isConversationFocused = options.isConversationFocused;
    this.#onDelivered = options.onDelivered;
    this.#activateBeforePaste = options.activateBeforePaste ?? true;
    this.#onTiming = options.onTiming;
    this.#now = options.now ?? (() => performance.now());
  }

  #timing(provider: string, stage: string, startedAt: number,
          outcome: "ok" | "failed" | "skipped"): void {
    reportDesktopTiming(this.#onTiming, { provider, operation: "input", stage,
      durationMs: this.#now() - startedAt, outcome });
  }

  /**
   * Raises the destination while the wearer is still speaking, so delivery does
   * not have to. Best effort: a refusal here is reported by the submit that
   * follows, which activates again, on the path where the wearer can act on it.
   */
  async prepareTarget(target: string): Promise<void> {
    // Only an application the Bridge itself resolved is raised. An identifier
    // supplied by the Watch names "the window in front" and is never a reason
    // to bring some other application forward.
    const resolved = this.#resolveApplication?.(target) ?? PROVIDER_BUNDLE_IDS[target] ?? null;
    if (!resolved) return;
    const startedAt = this.#now();
    try {
      await this.#input.activate(resolved);
      this.#timing(target, "prepare_activate", startedAt, "ok");
    } catch (error) {
      this.#timing(target, "prepare_activate", startedAt, "failed");
      throw error;
    }
  }

  /**
   * `target` is either a provider name, which is brought forward first, or a
   * bundle id, which is delivered to wherever it already is. An empty target
   * means "the window that currently has focus".
   */
  async submitText(target: string, text: string, context?: VoiceDeliveryContext): Promise<string> {
    const totalStartedAt = this.#now();
    const selectedProvider = context?.target.provider === "window"
      ? context.target.sessionId : context?.target.provider;
    const selectedConversation = context?.target.conversationId;
    const requireSelectedConversation = (): void => {
      if (selectedConversation && selectedProvider && this.#isConversationFocused &&
          !this.#isConversationFocused(selectedProvider, selectedConversation)) {
        this.#timing(selectedProvider, "total", totalStartedAt, "failed");
        throw new VoiceFailure("window_focus_changed",
          "The selected desktop task is not focused. Select it again and retry.",
          "conversation_not_focused");
      }
    };
    requireSelectedConversation();
    // Sanitised once, here, so the count kept for Reset is of the text that
    // was actually inserted.
    text = sanitizeDictationText(text);
    if (text.length === 0) {
      this.#timing(selectedProvider ?? target, "total", totalStartedAt, "failed");
      throw new VoiceFailure("provider_rejected", "There is no text to send.", "input_empty");
    }
    const focused = this.#resolveApplication?.(target) ?? null;
    // An application the Bridge resolved - the provider's own desktop app, or
    // the one its focus command raised for that provider's session - is a known
    // destination. Anything else is an identifier chosen by the Watch.
    const known = focused ?? PROVIDER_BUNDLE_IDS[target] ?? null;
    let deliveryTarget = known ?? target;
    let result;
    try {
      if (known === null) {
        // Default deny. A Watch-chosen destination is honoured only as "the
        // window that already has focus": it is never raised, and never a
        // terminal. The verified frontmost identity then pins the paste.
        const stageStartedAt = this.#now();
        const frontmost = await this.#input.frontmost();
        if (target.length > 0 && frontmost.bundleId !== target) {
          throw new ActiveWindowInputError("focus_changed",
            "The window chosen on the Watch is no longer in front. Click back into it and retry.");
        }
        if (isTerminalApplication(frontmost.bundleId)) {
          throw new ActiveWindowInputError("target_not_allowed",
            "Dictation is not pasted into a terminal window. Choose the task on the Watch instead.");
        }
        deliveryTarget = frontmost.bundleId;
        this.#timing(selectedProvider ?? target, "resolve_window", stageStartedAt, "ok");
      }
      // A provider alias names an application, not an exact Windows HWND. Paste,
      // Reset and Send deliberately reject such aliases. Resolve it to the
      // currently focused provider window, or activate the sole matching window,
      // before performing the focus-checked paste.
      if (/^provider:(?:codex|claude)$/u.test(deliveryTarget)) {
        const stageStartedAt = this.#now();
        const current = await this.#input.frontmost(deliveryTarget, 0).catch(() => null);
        deliveryTarget = current?.bundleId ?? (await this.#input.activate(deliveryTarget)).bundleId;
        this.#timing(selectedProvider ?? target, "resolve_window", stageStartedAt, "ok");
      }
      // Bringing the application forward is what makes the Watch's choice
      // authoritative. It is skipped for an empty target so plain dictation
      // still goes to whatever the wearer is already looking at, and skipped
      // when the application is already frontmost - prepareTarget has usually
      // done it during the recording, and repeating it there added up to two
      // seconds to the one step the wearer is actually waiting on.
      if (this.#activateBeforePaste && deliveryTarget && known !== null) {
        const stageStartedAt = this.#now();
        const frontmost = await this.#input.frontmost().catch(() => null);
        if (frontmost?.bundleId !== deliveryTarget) {
          deliveryTarget = (await this.#input.activate(deliveryTarget)).bundleId;
          this.#timing(selectedProvider ?? target, "ensure_frontmost", stageStartedAt, "ok");
        } else {
          this.#timing(selectedProvider ?? target, "ensure_frontmost", stageStartedAt, "skipped");
        }
      }
      // Window observation and activation are asynchronous. A later Watch tap
      // may switch the same Electron HWND to another task while those calls are
      // in flight, which an HWND-only helper cannot distinguish. Re-check the
      // Bridge's exact conversation immediately before issuing any input.
      requireSelectedConversation();
      const pasteStartedAt = this.#now();
      result = await this.#input.paste(text, deliveryTarget || undefined);
      this.#timing(selectedProvider ?? target, "paste", pasteStartedAt, "ok");
    } catch (error) {
      this.#timing(selectedProvider ?? target, "total", totalStartedAt, "failed");
      // The helper's hint is written to be actionable on a 466x466 screen, so it
      // is carried through rather than replaced by a generic delivery failure.
      if (error instanceof ActiveWindowInputError) {
        // The hint stays in the Bridge log; the Watch gets a bounded code it
        // renders its own fixed text for.
        throw new VoiceFailure(HELPER_CODE_TO_VOICE_CODE[error.code] ?? "provider_rejected",
          error.hint, error.code);
      }
      throw error;
    }

    this.#onDelivery?.({ app: result.app, application: applicationOfTarget(result.bundleId),
      verified: result.verified ?? null,
      editableFocused: result.editableFocused ?? null, focusedRole: result.focusedRole ?? null });
    // Recorded before the read-back verdict below: the keystroke landed either
    // way, so a Reset must be able to take back exactly what went in.
    this.#onDelivered?.({
      bundleId: result.bundleId,
      graphemes: measureDelivery(text),
      ...(context ? { voiceSessionId: context.voiceSessionId, target: context.target } : {}),
    });

    // Tri-state collapses to two here on purpose. "Unverifiable" is the normal
    // case for Electron applications such as Claude Desktop, so treating it as
    // failure would fail the most common path; only a read-back that positively
    // shows the text is absent is a failure.
    if (result.verified === false) {
      this.#timing(selectedProvider ?? target, "total", totalStartedAt, "failed");
      throw new VoiceFailure("window_not_applied",
        `${result.app} did not accept the text. Click into its input box and retry.`,
        "paste_not_applied");
    }
    this.#timing(selectedProvider ?? target, "total", totalStartedAt, "ok");
    return `window-${result.bundleId}`;
  }
}
