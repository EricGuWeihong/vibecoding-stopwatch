/**
 * Bounded, non-sensitive failure vocabulary for the voice pipeline.
 *
 * The Watch previously collapsed every voice failure into one "VOICE FAILED"
 * screen and the Bridge only logged a coarse category, so a silent microphone,
 * an expired ASR credential and a cloud timeout were indistinguishable without
 * reflashing firmware. These codes travel with the rejection so a single
 * reproduction identifies the stage. No code carries a credential, a workspace
 * identifier, a session id or any transcript text.
 */
export const VOICE_ERROR_CODES = [
  "voice_unsupported",
  "not_controller",
  "stale_lease",
  "target_not_writable",
  "invalid_request",
  "session_timeout",
  "audio_hash_mismatch",
  "asr_config",
  "asr_auth",
  "asr_transport",
  "asr_idle_timeout",
  "asr_task_failed",
  "asr_timeout",
  "asr_no_speech",
  "asr_silent_audio",
  "asr_transcript_limit",
  "refiner_failed",
  "provider_rejected",
  // Active-window delivery. These are codes rather than the helper's own hint
  // text because the vocabulary is deliberately bounded: the Watch renders a
  // fixed string per code, so no free text can arrive at a 466x466 screen with
  // an unpredictable length, and nothing from the desktop leaks onto the wire.
  "window_focus_changed",
  "window_input_denied",
  "window_helper_missing",
  "window_not_applied",
  "window_app_not_running",
  "internal",
] as const;

export type VoiceErrorCode = (typeof VOICE_ERROR_CODES)[number];

export class VoiceFailure extends Error {
  readonly code: VoiceErrorCode;
  /** Bounded, non-sensitive measurements, e.g. `peak=3 rms=1 bytes=160000`. */
  readonly detail: string;

  constructor(code: VoiceErrorCode, message: string, detail = "") {
    super(message);
    this.name = "VoiceFailure";
    this.code = code;
    this.detail = detail.slice(0, 120).replace(/[\r\n]+/gu, " ");
  }
}

export function voiceErrorCode(error: unknown): VoiceErrorCode | null {
  return error instanceof VoiceFailure ? error.code : null;
}

export function voiceErrorDetail(error: unknown): string {
  return error instanceof VoiceFailure ? error.detail : "";
}

/**
 * Classifies a raw Bailian failure. The 23 second idle limit is documented only
 * through its message text and has been observed under two different error
 * codes, so the message is the discriminator rather than the code.
 */
export function classifyBailianFailure(code: string, message: string): VoiceErrorCode {
  const text = `${code} ${message}`.toLowerCase();
  if (/request timeout after \d+ seconds/u.test(text)) return "asr_idle_timeout";
  if (/client disconnected before task finished/u.test(text)) return "asr_transport";
  if (/invalidapikey|unauthor|forbidden|accessdenied|arrearage|expired/u.test(text)) return "asr_auth";
  if (/throttl|limit|quota/u.test(text)) return "asr_task_failed";
  return "asr_task_failed";
}
