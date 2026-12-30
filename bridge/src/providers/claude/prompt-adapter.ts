import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import type { VoicePromptAdapter } from "../../voice/wifi-voice-session.ts";
import { resolveClaudeExecutable } from "./cli-capability.ts";

export type ClaudePromptRunner = (
  executable: string,
  args: readonly string[],
  prompt: string,
  expectedSessionId: string,
) => Promise<string>;

function safeText(value: string, name: string, maxLength: number, allowLineFeed = false): void {
  if (value.length === 0 || value.length > maxLength ||
      (allowLineFeed ? /[\x00\r]/u : /[\x00\r\n]/u).test(value)) {
    throw new Error(`Invalid ${name}`);
  }
}

export const spawnClaudePrompt: ClaudePromptRunner = async (executable, args, prompt, expectedSessionId) =>
  await new Promise<string>((resolve, reject) => {
    const child = spawn(executable, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    let initializedExactSession = false;
    let stdoutBuffer = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error("Claude did not acknowledge the resumed session"));
    }, 9_000);
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > 64 * 1_024) {
        child.kill("SIGTERM");
        fail(new Error("Claude acknowledgement exceeded its size limit"));
        return;
      }
      let newline = stdoutBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line) {
          try {
            const event = JSON.parse(line) as Record<string, unknown>;
            if (event.type === "system" && event.subtype === "init") {
              if (event.session_id !== expectedSessionId) {
                child.kill("SIGTERM");
                fail(new Error("Claude initialized a different session"));
                return;
              }
              initializedExactSession = true;
            } else if (initializedExactSession && event.type === "user" &&
                       event.session_id === expectedSessionId &&
                       event.isReplay === true &&
                       typeof event.message === "object" && event.message !== null &&
                       (event.message as Record<string, unknown>).role === "user" &&
                       (event.message as Record<string, unknown>).content === prompt) {
              settled = true;
              clearTimeout(timer);
              resolve(`claude-dispatch-${child.pid ?? randomUUID()}`);
              child.stdout.resume();
              return;
            }
          } catch { /* only a valid stream-json event acknowledges dispatch */ }
        }
        newline = stdoutBuffer.indexOf("\n");
      }
    });
    child.stderr.resume();
    child.once("error", (error) => {
      fail(error);
    });
    child.once("exit", (code, signal) => fail(
      new Error(`Claude exited before acknowledging input (${code ?? signal ?? "unknown"})`)));
    child.once("spawn", () => {
      // Keep the reviewed prompt out of argv/process listings. Streaming input has
      // an explicit message boundary and --replay-user-messages gives us an exact
      // acknowledgement before the Watch reports that the prompt was accepted.
      const input = JSON.stringify({
        type: "user",
        message: { role: "user", content: prompt },
        parent_tool_use_id: null,
        session_id: expectedSessionId,
      }) + "\n";
      child.stdin.end(input, (error) => {
        if (error) fail(error);
      });
    });
  });

const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Not registered by the Bridge: Claude sessions receive dictation through the
 * focused window instead (see docs/product/decision-log.md). Kept for callers
 * that drive a headless session explicitly.
 */
export class ClaudeCliPromptAdapter implements VoicePromptAdapter {
  readonly provider = "claude" as const;
  readonly canResumeObserved = true;
  readonly #executable: string;
  readonly #runner: ClaudePromptRunner;

  constructor(options: { readonly executable?: string; readonly runner?: ClaudePromptRunner } = {}) {
    this.#executable = options.executable ?? resolveClaudeExecutable();
    this.#runner = options.runner ?? spawnClaudePrompt;
  }

  async submitText(sessionId: string, text: string): Promise<string> {
    // The id becomes the value of `--resume` on a command line. Anything other
    // than a UUID is refused, so a value beginning with `-` can never be read
    // by the CLI as another option.
    if (!CLAUDE_SESSION_ID.test(sessionId)) throw new Error("Invalid Claude sessionId");
    safeText(text, "Claude input", 16_000, true);
    return await this.#runner(this.#executable, [
      "--print", "--resume", sessionId,
      "--input-format", "stream-json", "--output-format", "stream-json",
      "--replay-user-messages", "--verbose",
      "--permission-mode", "default",
    ], text, sessionId);
  }
}
