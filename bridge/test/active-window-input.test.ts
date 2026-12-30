import assert from "node:assert/strict";
import test from "node:test";

import {
  ActiveWindowInput,
  ActiveWindowInputError,
  defaultInputHelperCommand,
  type HelperInvocation,
  type HelperRunner,
} from "../src/input/active-window-input.ts";

test("Windows uses the checked-in Python input helper without a shell", () => {
  const command = defaultInputHelperCommand("win32", "C:\\Users\\tester");
  assert.match(command.executable, /^[A-Za-z]:\\.*\\py\.exe$/u);
  assert.deepEqual(command.args.slice(0, 2), ["-3", command.args[1]]);
  assert.match(command.args[1]!, /VibeCodingInputHelper\.py$/u);
});

interface Call {
  readonly args: readonly string[];
  readonly stdin: string | null;
}

function recordingRunner(invocation: HelperInvocation): { runner: HelperRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: HelperRunner = async (_executable, args, stdin) => {
    calls.push({ args, stdin });
    return invocation;
  };
  return { runner, calls };
}

const ok = (stdout: string): HelperInvocation => ({ stdout, stderr: "", exitCode: 0 });

test("the transcript is passed on stdin and never as an argument", async () => {
  // A prompt in argv is readable by every process listing on the machine.
  const { runner, calls } = recordingRunner(ok('{"ok":true,"app":"Claude","bundleId":"x","characters":4}'));
  await new ActiveWindowInput({ executable: "helper", runner }).paste("把循环改成 map");
  assert.deepEqual(calls[0]!.args, ["paste"]);
  assert.equal(calls[0]!.stdin, "把循环改成 map");
  assert.ok(!calls[0]!.args.some((arg) => arg.includes("map")), "text must not reach argv");
});

test("a denied Accessibility grant keeps its actionable hint", async () => {
  // This hint is what the Watch shows, so losing it strands the user with a
  // failure they cannot act on.
  const { runner } = recordingRunner({
    stdout: "",
    stderr: '{"error":"accessibility_denied","hint":"Grant Accessibility in System Settings."}',
    exitCode: 1,
  });
  const input = new ActiveWindowInput({ executable: "helper", runner });
  const error = await input.paste("hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof ActiveWindowInputError);
  assert.equal(error.code, "accessibility_denied");
  assert.equal(error.hint, "Grant Accessibility in System Settings.");
});

test("an unstructured crash preserves what the helper actually said", async () => {
  const { runner } = recordingRunner({ stdout: "", stderr: "dyld: symbol not found", exitCode: 133 });
  const input = new ActiveWindowInput({ executable: "helper", runner });
  const error = await input.paste("hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof ActiveWindowInputError);
  assert.equal(error.code, "helper_failed");
  assert.match(error.hint, /symbol not found/);
});

test("empty text is refused before a process is spawned", async () => {
  const { runner, calls } = recordingRunner(ok("{}"));
  const input = new ActiveWindowInput({ executable: "helper", runner });
  await assert.rejects(() => input.paste(""), (error: unknown) =>
    error instanceof ActiveWindowInputError && error.code === "input_empty");
  assert.equal(calls.length, 0, "nothing should be spawned for empty input");
});

test("a success with no identifiable window is a failure, not an empty target", async () => {
  const { runner } = recordingRunner(ok('{"ok":true,"app":"","bundleId":""}'));
  const input = new ActiveWindowInput({ executable: "helper", runner });
  const error = await input.paste("hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof ActiveWindowInputError);
  assert.equal(error.code, "no_frontmost_application");
});

test("frontmost reports the window a send would land in", async () => {
  const { runner, calls } = recordingRunner(
    ok('{"app":"Terminal","bundleId":"com.apple.Terminal","trusted":true}'));
  const target = await new ActiveWindowInput({ executable: "helper", runner }).frontmost();
  assert.deepEqual(target, { app: "Terminal", bundleId: "com.apple.Terminal" });
  assert.deepEqual(calls[0]!.args, ["frontmost"]);
  assert.equal(calls[0]!.stdin, null);
});

test("frontmost can require the provider opened by a deep link", async () => {
  const token = "win32-window:123:456:Codex.exe";
  const { runner, calls } = recordingRunner(ok(JSON.stringify({ app: "Codex", bundleId: token })));
  assert.deepEqual(await new ActiveWindowInput({ executable: "helper", runner })
    .frontmost("provider:codex"), { app: "Codex", bundleId: token });
  assert.deepEqual(calls[0]!.args, ["frontmost", "provider:codex"]);
});

test("frontmost forwards a bounded wait for slow Windows deep links", async () => {
  const token = "win32-window:123:456:Claude.exe";
  const { runner, calls } = recordingRunner(ok(JSON.stringify({ app: "Claude", bundleId: token })));
  await new ActiveWindowInput({ executable: "helper", runner }).frontmost("provider:claude", 6_000);
  assert.deepEqual(calls[0]!.args, ["frontmost", "provider:claude", "6000"]);
  await assert.rejects(
    () => new ActiveWindowInput({ executable: "helper", runner }).frontmost("provider:claude", 10_001),
    (error: unknown) => error instanceof ActiveWindowInputError && error.code === "invalid_timeout",
  );
});

test("a provider URL is sent through helper stdin protocol rather than a shell", async () => {
  const { runner, calls } = recordingRunner(ok('{"ok":true}'));
  await new ActiveWindowInput({ executable: "helper", runner })
    .openUrl("claude://resume?session=11111111-2222-3333-4444-555555555555");
  assert.deepEqual(calls[0]!.args, [
    "open-url", "claude://resume?session=11111111-2222-3333-4444-555555555555",
  ]);
});

test("Claude Desktop local task focus is forwarded to the persistent Windows helper", async () => {
  const token = "win32-window:123:456:Claude.exe";
  const { runner, calls } = recordingRunner(ok(JSON.stringify({ app: "Claude", bundleId: token })));
  assert.deepEqual(await new ActiveWindowInput({ executable: "helper", runner })
    .focusClaudeSession("local_5e55101b-0000-4000-8000-00000000000b"),
  { app: "Claude", bundleId: token });
  assert.deepEqual(calls[0]!.args,
    ["focus-claude-session", "local_5e55101b-0000-4000-8000-00000000000b"]);
});

test("garbled output is reported as unreadable rather than parsed into a wrong target", async () => {
  const { runner } = recordingRunner(ok("not json"));
  const input = new ActiveWindowInput({ executable: "helper", runner });
  const error = await input.frontmost().catch((caught: unknown) => caught);
  assert.ok(error instanceof ActiveWindowInputError);
  assert.equal(error.code, "helper_unreadable");
});

test("the expected window is forwarded so a focus change can be refused", async () => {
  const { runner, calls } = recordingRunner(ok('{"ok":true,"app":"Claude","bundleId":"com.anthropic.claudefordesktop"}'));
  await new ActiveWindowInput({ executable: "helper", runner })
    .paste("hi", "com.anthropic.claudefordesktop");
  assert.deepEqual(calls[0]!.args, ["paste", "com.anthropic.claudefordesktop"]);
});

test("an exact Windows target mismatch is rejected even when the helper exits successfully", async () => {
  const expected = "win32-window:123:456:Claude.exe";
  const { runner } = recordingRunner(ok(JSON.stringify({
    ok: true, app: "Claude", bundleId: "win32-window:999:456:Claude.exe", characters: 2,
  })));
  const input = new ActiveWindowInput({ executable: "helper", runner });
  await assert.rejects(() => input.paste("hi", expected), (error: unknown) =>
    error instanceof ActiveWindowInputError && error.code === "focus_changed");
});

test("clear and enter forward the exact delivered Windows target", async () => {
  const token = "win32-window:123:456:Claude.exe";
  const calls: (readonly string[])[] = [];
  const runner: HelperRunner = async (_executable, args) => {
    calls.push(args);
    return ok(JSON.stringify({ ok: true, app: "Claude", bundleId: token }));
  };
  const input = new ActiveWindowInput({ executable: "helper", runner });
  await input.clear(token);
  await input.submit(token);
  assert.deepEqual(calls, [["clear", token], ["enter", token]]);
});

test("helper target fields are bounded and cannot contain control characters", async () => {
  for (const stdout of [
    JSON.stringify({ app: "Claude\nother", bundleId: "win32-window:1:2:Claude.exe" }),
    JSON.stringify({ app: "x".repeat(300), bundleId: "win32-window:1:2:Claude.exe" }),
    JSON.stringify({ app: "Claude", bundleId: "x".repeat(300) }),
  ]) {
    const { runner } = recordingRunner(ok(stdout));
    await assert.rejects(() => new ActiveWindowInput({ executable: "helper", runner }).frontmost(),
      (error: unknown) => error instanceof ActiveWindowInputError && error.code === "helper_unreadable");
  }
});

test("a focus change is surfaced with the window that stole it", async () => {
  const { runner } = recordingRunner({
    stdout: "",
    stderr: '{"error":"focus_changed","hint":"Focus moved to Safari before sending. Click back into the intended window and retry."}',
    exitCode: 1,
  });
  const input = new ActiveWindowInput({ executable: "helper", runner });
  const error = await input.paste("hi", "com.anthropic.claudefordesktop").catch((caught: unknown) => caught);
  assert.ok(error instanceof ActiveWindowInputError);
  assert.equal(error.code, "focus_changed");
  assert.match(error.hint, /Safari/);
});

test("a confirmed paste reports verification, an unconfirmable one omits it", async () => {
  // An app that hides its text from the Accessibility API must not be reported
  // as a failed send - the paste probably worked, it just cannot be proven.
  const confirmed = recordingRunner(ok('{"ok":true,"app":"文本编辑","bundleId":"com.apple.TextEdit","characters":24,"verified":true}'));
  const result = await new ActiveWindowInput({ executable: "helper", runner: confirmed.runner }).paste("x");
  assert.equal(result.verified, true);

  const opaque = recordingRunner(ok('{"ok":true,"app":"Claude","bundleId":"com.anthropic.claudefordesktop","characters":24}'));
  const unknown = await new ActiveWindowInput({ executable: "helper", runner: opaque.runner }).paste("x");
  assert.equal(unknown.verified, undefined);
  assert.equal(unknown.app, "Claude");
});

test("a paste that provably did not land is reported as unverified, not as success", async () => {
  const { runner } = recordingRunner(ok('{"ok":true,"app":"X","bundleId":"y","characters":2,"verified":false}'));
  const result = await new ActiveWindowInput({ executable: "helper", runner }).paste("hi");
  assert.equal(result.verified, false);
});

// Reset used to be Cmd+A then Delete, which empties the field including whatever
// the wearer had already typed. Removing exactly what was inserted lets a bad
// transcription be retried without losing the surrounding draft.
test("backspace removes an exact bounded count from the expected application", async () => {
  const calls: (readonly string[])[] = [];
  const runner: HelperRunner = async (_executable, args) => {
    calls.push(args);
    return { stdout: '{"ok":true,"app":"Claude","bundleId":"com.anthropic.claudefordesktop","removed":4}', stderr: "", exitCode: 0 };
  };
  const input = new ActiveWindowInput({ executable: "helper", runner });

  await input.backspace(4, "com.anthropic.claudefordesktop");

  assert.deepEqual(calls, [["backspace", "4", "com.anthropic.claudefordesktop"]]);
});

test("backspace refuses a count that is not a positive whole number", async () => {
  const runner: HelperRunner = async () => ({ stdout: "{}", stderr: "", exitCode: 0 });
  const input = new ActiveWindowInput({ executable: "helper", runner });
  for (const count of [0, -1, 1.5, Number.NaN, 10_000]) {
    await assert.rejects(() => input.backspace(count), /count/i, `accepted ${count}`);
  }
});
