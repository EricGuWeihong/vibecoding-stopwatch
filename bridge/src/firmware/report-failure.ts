/**
 * Prints why a gate failed, not just which command failed.
 *
 * `execFile` rejections carry the child's captured output on the error object.
 * Reporting only `message` collapsed every failure to "Command failed: <argv>",
 * which forces the operator to re-run the step by hand to learn the reason.
 */
export function reportGateFailure(error: unknown, write: (text: string) => void = (text) => process.stderr.write(text)): void {
  write(`${error instanceof Error ? error.message : String(error)}\n`);
  const failure = error as { stdout?: unknown; stderr?: unknown };
  for (const stream of ["stdout", "stderr"] as const) {
    const value = failure[stream];
    const text = typeof value === "string" ? value.trimEnd() : "";
    if (!text) continue;
    const lines = text.split("\n");
    // The failing assertion is at the end of a test or build run.
    const tail = lines.length > 120 ? lines.slice(-120) : lines;
    write(`--- ${stream} (last ${tail.length} of ${lines.length} lines) ---\n`);
    write(`${tail.join("\n")}\n`);
  }
}
