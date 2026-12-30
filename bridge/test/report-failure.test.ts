import assert from "node:assert/strict";
import test from "node:test";

import { reportGateFailure } from "../src/firmware/report-failure.ts";

function capture(error: unknown): string {
  let output = "";
  reportGateFailure(error, (text) => { output += text; });
  return output;
}

test("a gate failure reports the child output, not only the command line", () => {
  const error = Object.assign(new Error("Command failed: node --test a.test.ts"), {
    stdout: "ok 1 - first\nnot ok 2 - second\n  error: 'boom'\n",
    stderr: "",
  });
  const output = capture(error);
  assert.match(output, /Command failed: node --test a\.test\.ts/u);
  assert.match(output, /not ok 2 - second/u, "the failing assertion must be visible");
  assert.match(output, /--- stdout \(last 3 of 3 lines\) ---/u);
  assert.doesNotMatch(output, /--- stderr/u, "an empty stream must not add noise");
});

test("only the tail of a long run is kept, and the count states what was dropped", () => {
  const error = Object.assign(new Error("Command failed"), {
    stdout: Array.from({ length: 400 }, (_, index) => `line ${index}`).join("\n"),
  });
  const output = capture(error);
  assert.match(output, /--- stdout \(last 120 of 400 lines\) ---/u);
  assert.match(output, /line 399/u);
  assert.doesNotMatch(output, /line 279\b/u);
});

test("a plain error still reports its message", () => {
  assert.equal(capture(new Error("no candidate")), "no candidate\n");
  assert.equal(capture("raw string"), "raw string\n");
});
