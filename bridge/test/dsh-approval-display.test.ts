import assert from "node:assert/strict";
import test from "node:test";
import { DSH_APPROVAL_VERBS, classifyDshTool, describeDshApproval, fitUtf8 } from "../src/providers/dsh/approval-display.ts";
import { watchCanRender } from "../src/ui/watch-font.ts";

test("DSH approval intent verbs are drawable by the Watch font", () => {
  for (const verb of [...Object.values(DSH_APPROVAL_VERBS), "使用工具", "·", "…"]) assert.ok(watchCanRender(verb), verb);
});

test("DSH tools classify by name", () => {
  for (const name of ["shell", "pwsh", "bash", "powershell", "exec_command", "run_shell_command", "local_shell"]) {
    assert.equal(classifyDshTool(name), "command", name);
  }
  for (const name of ["write", "edit", "multi_edit", "apply_patch", "write_file", "str_replace"]) {
    assert.equal(classifyDshTool(name), "edit", name);
  }
  for (const name of ["read", "read_file", "view"]) assert.equal(classifyDshTool(name), "read", name);
  for (const name of ["web_fetch", "web_search", "fetch", "http_request"]) assert.equal(classifyDshTool(name), "network", name);
  for (const name of ["grep", "glob", "ssh_keys"]) assert.equal(classifyDshTool(name), "tool", name);
});

test("DSH approval display: intent title and the operation first", () => {
  const command = describeDshApproval({ toolName: "pwsh", sessionTitle: "Example project",
    arguments: JSON.stringify({ description: "Push", command: "git push origin main" }) });
  assert.deepEqual(command, { intent: "command", title: "执行命令 · Example project",
    detail: "git push origin main", complete: true });

  // What is written is an argument too: it follows the path.
  const edit = describeDshApproval({ toolName: "edit", sessionTitle: null,
    arguments: JSON.stringify({ file_path: "C:/repo/a.ts", old_string: "x", new_string: "y" }) });
  assert.deepEqual(edit, { intent: "edit", title: "修改文件",
    detail: 'C:/repo/a.ts · {"old_string":"x","new_string":"y"}', complete: true });

  const patch = describeDshApproval({ toolName: "apply_patch",
    arguments: JSON.stringify({ input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: src/b.ts\n+x\n*** End Patch" }) });
  assert.equal(patch.title, "修改文件");
  assert.equal(patch.detail,
    'src/a.ts, src/b.ts · {"input":"*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n*** Add File: src/b.ts\\n+x\\n*** End Patch"}');
  assert.equal(patch.complete, true);

  const read = describeDshApproval({ toolName: "read", arguments: JSON.stringify({ file_path: "README.md" }) });
  assert.deepEqual(read, { intent: "read", title: "读取文件", detail: "README.md", complete: true });

  const web = describeDshApproval({ toolName: "web_fetch", sessionTitle: "调研",
    arguments: JSON.stringify({ url: "https://example.com/a?b=1" }) });
  assert.deepEqual(web, { intent: "network", title: "访问网络 · 调研", detail: "https://example.com/a?b=1", complete: true });

  const other = describeDshApproval({ toolName: "glob", arguments: JSON.stringify({ pattern: "**/*.ts",  path: "src" }) });
  assert.deepEqual(other, { intent: "tool", title: "使用工具 glob", detail: '{"pattern":"**/*.ts","path":"src"}', complete: true });

  // Arguments that are not JSON are shown as sent.
  const raw = describeDshApproval({ toolName: "shell", arguments: "ls -la" });
  assert.equal(raw.detail, "ls -la");
  // A patch sent as bare text is shown whole after the paths it names.
  const bare = describeDshApproval({ toolName: "apply_patch", arguments: "*** Update File: a.ts\n+y" });
  assert.equal(bare.detail, "a.ts · *** Update File: a.ts +y");
  // A command tool without a recognised field falls back to the compact arguments.
  const odd = describeDshApproval({ toolName: "bash", arguments: JSON.stringify({ argv: 3 }) });
  assert.equal(odd.detail, '{"argv":3}');
  // A command given as an argv array reads as one line.
  assert.equal(describeDshApproval({ toolName: "exec", arguments: JSON.stringify({ command: ["git", "status"] }) }).detail,
    "git status");
});

test("DSH approval display shows every argument, not only the operation", () => {
  // Extra arguments follow the operation; only the agent's own `description` is left out.
  const extra = describeDshApproval({ toolName: "pwsh",
    arguments: JSON.stringify({ description: "List", command: "dir", workdir: "C:/repo", env: { A: "1" }, timeoutMs: 5 }) });
  assert.equal(extra.detail, 'dir · {"workdir":"C:/repo","env":{"A":"1"},"timeoutMs":5}');
  assert.equal(extra.complete, true);
  const fetch = describeDshApproval({ toolName: "web_fetch",
    arguments: JSON.stringify({ url: "https://example.com", method: "POST", body: "x=1" }) });
  assert.equal(fetch.detail, 'https://example.com · {"method":"POST","body":"x=1"}');

  // Two keys that could each be the operation: neither is promoted, both are shown by name.
  const both = describeDshApproval({ toolName: "shell",
    arguments: JSON.stringify({ command: "echo hi", script: "rm -rf build", description: "tidy" }) });
  assert.equal(both.detail, '{"command":"echo hi","script":"rm -rf build","description":"tidy"}');
  assert.equal(both.complete, true);
  const twoPaths = describeDshApproval({ toolName: "write", arguments: JSON.stringify({ path: "a.txt", file_path: "b.txt", content: "z" }) });
  assert.ok(twoPaths.detail.includes('"path":"a.txt"') && twoPaths.detail.includes('"file_path":"b.txt"') &&
    twoPaths.detail.includes('"content":"z"'), twoPaths.detail);

  // A non-text value under an operation key is not lost either.
  const nested = describeDshApproval({ toolName: "shell", arguments: JSON.stringify({ command: { run: "x" } }) });
  assert.equal(nested.detail, '{"command":{"run":"x"}}');
});

test("DSH approval display: arguments that do not fit leave the approval to the computer", () => {
  // The command fits on its own, the written content does not: incomplete.
  const write = describeDshApproval({ toolName: "write",
    arguments: JSON.stringify({ file_path: "notes.md", content: "y".repeat(600) }) });
  assert.equal(write.complete, false);
  assert.ok(write.detail.startsWith("notes.md · ") && write.detail.endsWith("…"));
  assert.ok(Buffer.byteLength(write.detail, "utf8") <= 512);
  const padded = describeDshApproval({ toolName: "pwsh",
    arguments: JSON.stringify({ command: "git status", stdin: "x".repeat(500) }) });
  assert.equal(padded.complete, false);
  // A long description alone does not push an approval off the Watch.
  const described = describeDshApproval({ toolName: "pwsh",
    arguments: JSON.stringify({ command: "git status", description: "d".repeat(600) }) });
  assert.deepEqual([described.detail, described.complete], ["git status", true]);
  // Exactly at the field size is still complete.
  const exact = describeDshApproval({ toolName: "shell", arguments: JSON.stringify({ command: "e".repeat(512) }) });
  assert.equal(exact.complete, true);
});

test("DSH approval display fits the Watch fields with an ellipsis", () => {
  const long = describeDshApproval({ toolName: "shell", sessionTitle: "会话".repeat(80),
    arguments: JSON.stringify({ command: "x".repeat(600) }) });
  assert.ok(Buffer.byteLength(long.title, "utf8") <= 160 && long.title.startsWith("执行命令 · 会话") && long.title.endsWith("…"));
  assert.equal(Buffer.byteLength(long.detail, "utf8"), 512);
  assert.ok(long.detail.endsWith("…"));
  assert.equal(long.complete, false);
  // Cuts never split a code point.
  const cjk = fitUtf8("汉".repeat(300), 512);
  assert.ok(Buffer.byteLength(cjk, "utf8") <= 512 && /^汉+…$/u.test(cjk));
  assert.equal(fitUtf8("short", 512), "short");
  // A conversation title the font cannot draw is left off rather than shown as "?".
  const unreadable = describeDshApproval({ toolName: "read", sessionTitle: "𠀀𠀁𠀂𠀃",
    arguments: JSON.stringify({ path: "a" }) });
  assert.equal(unreadable.title, "读取文件");
  // Symbols the font lacks are respelled, never left as boxes.
  const respelled = describeDshApproval({ toolName: "read", sessionTitle: "A→B", arguments: "{}" });
  assert.equal(respelled.title, "读取文件 · A->B");
  assert.ok(watchCanRender(respelled.title));
});

test("DSH approval display: characters the Watch cannot draw keep the approval on the computer", () => {
  const emoji = describeDshApproval({ toolName: "pwsh", arguments: JSON.stringify({ command: "echo \u{1F680} ship" }) });
  assert.equal(emoji.complete, false);
  const rare = describeDshApproval({ toolName: "pwsh", arguments: JSON.stringify({ command: "echo \u946B" }) });
  assert.equal(rare.complete, false);
  const symbols = describeDshApproval({ toolName: "pwsh", arguments: JSON.stringify({ command: "a \u2192 b" }) });
  assert.equal(symbols.complete, true);
  assert.equal(symbols.detail, "a -> b");
});

test("DSH approval display: description is left out only for shell commands", () => {
  const issue = describeDshApproval({ toolName: "write_issue",
    arguments: JSON.stringify({ path: "notes.md", description: "real content" }) });
  assert.match(issue.detail, /real content/u);
  const shell = describeDshApproval({ toolName: "pwsh",
    arguments: JSON.stringify({ command: "dir", description: "List" }) });
  assert.equal(shell.detail, "dir");
});
