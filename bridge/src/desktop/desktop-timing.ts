export type DesktopTimingOutcome = "ok" | "failed" | "skipped";

export interface DesktopTimingEvent {
  readonly provider: string;
  readonly operation: "focus" | "voice" | "input";
  readonly stage: string;
  readonly durationMs: number;
  readonly outcome: DesktopTimingOutcome;
}

export type DesktopTimingObserver = (event: DesktopTimingEvent) => void;

/**
 * Timing must never affect navigation or delivery. Observers receive only fixed
 * stage names and numbers: no transcript, host, task, session or window token.
 */
export function reportDesktopTiming(observer: DesktopTimingObserver | undefined,
                                    event: DesktopTimingEvent): void {
  if (!observer) return;
  try {
    observer(Object.freeze({ ...event, durationMs: Math.max(0, event.durationMs) }));
  } catch {
    // Diagnostics are deliberately fail-open so a logging problem cannot break
    // a Watch action that would otherwise have succeeded.
  }
}

export const writeDesktopTiming: DesktopTimingObserver = (event) => {
  process.stderr.write(`VibeCoding Desktop timing ${event.operation}.${event.stage}` +
    ` provider=${event.provider} outcome=${event.outcome}` +
    ` duration=${Math.round(event.durationMs)}ms\n`);
};
