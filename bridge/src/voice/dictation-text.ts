/**
 * Makes transcribed text safe to hand to a paste.
 *
 * The text comes from a cloud recogniser and a cloud rewriting model, and it is
 * delivered as keystrokes into whatever field has focus. A line break there is
 * not formatting: in a chat box it sends the message, in a shell it runs the
 * line. Escape, backspace and the other control characters are likewise
 * commands to the receiving application rather than text.
 *
 * So every line break and tab becomes one ordinary space - the same single-line
 * rule the local short-dictation path already applies - and every other C0/C1
 * control character is removed. Ordinary spaces are kept. No destination is
 * exempt: no supported target needs a multi-line prompt, and the wearer presses
 * Send as a separate, explicit step.
 */
// A break together with the spaces around it folds to exactly one space, so
// folding never manufactures a run of spaces; spaces elsewhere are untouched.
const LINE_BREAKS = / *[\t\n\u000b\u000c\r\u0085\u2028\u2029][ \t\n\u000b\u000c\r\u0085\u2028\u2029]*/gu;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/gu;

export function sanitizeDictationText(text: string): string {
  return text.replace(LINE_BREAKS, " ").replace(CONTROLS, "").trim();
}
