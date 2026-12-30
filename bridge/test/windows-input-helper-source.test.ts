import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("Windows input helper supports explicit Reset and Send without auto-submitting a paste", async () => {
  const source = await readFile(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url), "utf8");
  assert.match(source, /GetForegroundWindow/u);
  assert.match(source, /SetForegroundWindow/u);
  assert.match(source, /AttachThreadInput/u);
  assert.match(source, /BringWindowToTop/u);
  assert.match(source, /command == "activate"/u);
  assert.match(source, /command == "open-url"/u);
  assert.match(source, /command == "focus-claude-session"/u);
  assert.match(source, /from pywinauto import Desktop/u);
  assert.match(source, /ShellExecuteW/u);
  assert.match(source, /focus_changed/u);
  assert.match(source, /VK_CONTROL/u);
  assert.match(source, /VK_V/u);
  assert.match(source, /command == "backspace"/u);
  assert.match(source, /command == "clear"/u);
  assert.match(source, /command == "enter"/u);
  assert.match(source, /sys\.argv\[1\] == "serve"/u);
  assert.match(source, /VK_RETURN/u);
  assert.match(source, /GetGUIThreadInfo/u);
  assert.match(source, /target_not_editable/u);
  assert.match(source, /ambiguous_application/u);
  assert.match(source, /win32-window:/u);
  assert.doesNotMatch(source, /candidates\[0\]/u);
  const pasteStart = source.indexOf("def run_paste");
  const pasteEnd = source.indexOf("\ndef ", pasteStart + 1);
  const pasteBody = source.slice(pasteStart, pasteEnd);
  assert.doesNotMatch(pasteBody, /VK_RETURN/u);
});

test("Windows helper relaxes native edit detection only for allowlisted Electron providers", async () => {
  const source = await readFile(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url), "utf8");
  assert.match(source, /not editable and not is_provider_image\(target\[2\]\)/u);
  assert.match(source, /editableFocused=editable/u);
});

test("Windows helper server handles multiple commands in one interpreter", () => {
  const helper = fileURLToPath(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url));
  const input = [
    JSON.stringify({ id: 1, args: ["check"], stdin: null }),
    JSON.stringify({ id: 2, args: ["check", "测试 UTF-8。"], stdin: null }),
  ].join("\n") + "\n";
  const result = spawnSync("py.exe", ["-3", helper, "serve"], { encoding: "utf8", input });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.deepEqual(responses.map((response) => [response.id, response.exitCode]), [[1, 0], [2, 0]]);
});

test("Windows provider matching uses exact executable allowlists, not window-title substrings", () => {
  const helper = fileURLToPath(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url));
  const script = `import importlib.util; s=importlib.util.spec_from_file_location('h',r'${helper.replaceAll("'", "''")}'); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.matches('provider:codex','Codex.exe','')); print(m.matches('provider:codex','explorer.exe','Codex settings')); print(m.matches('provider:dsh','DeepSeek Harness.exe','')); print(m.matches('provider:dsh','DSH Desktop.exe','')); print(m.encode_target(123,456,'Codex.exe')); print(m.encode_target(321,654,'DeepSeek Harness.exe')); print(m.parse_target('win32-window:321:654:DeepSeek Harness.exe'))`;
  const result = spawnSync("py.exe", ["-3", "-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [
    "True", "False", "True", "False", "win32-window:123:456:Codex.exe",
    "win32-window:321:654:DeepSeek Harness.exe", "(321, 654, 'DeepSeek Harness.exe')",
  ]);
});

test("Windows SendInput ABI uses the required 40-byte x64 INPUT structure", () => {
  const helper = fileURLToPath(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url));
  const script = `import importlib.util,ctypes; s=importlib.util.spec_from_file_location('h',r'${helper.replaceAll("'", "''")}'); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(ctypes.sizeof(m.INPUT))`;
  const result = spawnSync("py.exe", ["-3", "-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "40");
});

test("Windows helper decodes Node stdin as UTF-8 instead of the system code page", () => {
  const helper = fileURLToPath(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url));
  const script = `import importlib.util,io; s=importlib.util.spec_from_file_location('h',r'${helper.replaceAll("'", "''")}'); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.sys.stdin=io.TextIOWrapper(io.BytesIO('测试 CODEX。'.encode('utf-8')),encoding='cp936'); print(m.read_stdin_text().encode('unicode_escape').decode('ascii'))`;
  const result = spawnSync("py.exe", ["-3", "-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), String.raw`\u6d4b\u8bd5 CODEX\u3002`);
});

test("Windows helper pins structured stdout and stderr to UTF-8", async () => {
  const source = await readFile(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url), "utf8");
  assert.match(source, /sys\.stdout\.reconfigure\(encoding="utf-8"/u);
  assert.match(source, /sys\.stderr\.reconfigure\(encoding="utf-8"/u);
  assert.match(source, /sys\.stdin\.reconfigure\(encoding="utf-8"/u);
});

test("Claude UIA focus never opens Search to switch a task", async () => {
  const source = await readFile(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url), "utf8");
  assert.doesNotMatch(source, /send_keys\("\^k"\)/u);
  const focusStart = source.indexOf("def focus_claude_session");
  const focusEnd = source.indexOf("\ndef ", focusStart + 1);
  const focusBody = source.slice(focusStart, focusEnd);
  assert.doesNotMatch(focusBody, /search\.invoke/u);
  assert.doesNotMatch(focusBody, /command-palette-item-/u);
  assert.match(focusBody, /find_claude_sidebar_session_button/u);
  assert.match(source, /command-palette-input/u);
  assert.match(source, /ambiguous_session/u);
  assert.match(source, /session_not_visible/u);
  assert.match(source, /find_claude_element\(window, control_type="Edit", name="Prompt"/u);
  assert.match(source, /dismiss_claude_palette/u);
  assert.match(source, /current_claude_session_id\(\) != session_id/u);
  assert.match(source, /Claude did not confirm the selected task/u);
});

test("Claude paste reuses only a recent exact task and keyboard-focused Prompt", async () => {
  const source = await readFile(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url), "utf8");
  assert.match(source, /CLAUDE_PROMPT_CACHE_TTL_SECONDS = 2\.0/u);
  assert.match(source, /cached_target\[:3\] != target\[:3\]/u);
  assert.match(source, /current_claude_session_id\(\) != session_id/u);
  assert.match(source, /prompt\.has_keyboard_focus\(\)/u);
  assert.match(source, /if recent_claude_prompt\(before\):/u);
  assert.match(source, /else:\s+role, _ = focus_claude_prompt\(before\)/u);
});
