/**
 * What the Watch shows for an approval is what the wearer approves. The device
 * field holds 512 UTF-8 bytes, so an operation that does not fit is never
 * shortened to fit: it is simply not offered on the Watch, and stays with the
 * desktop prompt where the whole operation is visible.
 */
export const WATCH_APPROVAL_DETAIL_MAX_BYTES = 512;

/**
 * Serialises the fields that decide an approval as one JSON object.
 *
 * JSON keeps a newline or a tab inside a shell command visible as `\n` / `\t`
 * instead of letting the Watch text projection fold it into a space, and runs
 * of spaces are escaped for the same reason: literal whitespace in a command is
 * meaningful and must not be presented as a different command.
 */
export function encodeApprovalOperation(operation: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(operation).replace(/ {2,}/gu, (spaces) => "\\u0020".repeat(spaces.length));
}

/** True only when the whole text can be shown on the Watch without shortening. */
export function fitsWatchApprovalDetail(detail: string): boolean {
  return detail.length > 0 && Buffer.byteLength(detail, "utf8") <= WATCH_APPROVAL_DETAIL_MAX_BYTES &&
    !/[\x00-\x1f\x7f]/u.test(detail);
}
