import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";

const ROOT = process.cwd();
const EXTERNAL_MARKDOWN = [
  ".git/**",
  "**/node_modules/**",
  "firmware/toolchains/**",
  "firmware/vendor/**",
  "firmware/vibecoding-stopwatch/build/**",
  "firmware/vibecoding-stopwatch/components/**",
  "firmware/vibecoding-stopwatch/managed_components/**",
];
const MARKDOWN_FILES = globSync("**/*.md", {
  cwd: ROOT,
  exclude: EXTERNAL_MARKDOWN,
});

test("all local Markdown links resolve", () => {
  const missing: string[] = [];
  for (const relativeFile of MARKDOWN_FILES) {
    const source = readFileSync(resolve(ROOT, relativeFile), "utf8");
    for (const match of source.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      let target = match[1].trim();
      if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      const path = decodeURIComponent(target.split("#", 1)[0]);
      if (!existsSync(resolve(ROOT, dirname(relativeFile), path))) missing.push(`${relativeFile} -> ${target}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("Markdown files have no trailing whitespace", () => {
  const failures: string[] = [];
  for (const relativeFile of MARKDOWN_FILES) {
    const lines = readFileSync(resolve(ROOT, relativeFile), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (/[ \t]+$/.test(line)) failures.push(`${relativeFile}:${index + 1}`);
    });
  }
  assert.deepEqual(failures, []);
});
