import assert from "node:assert/strict";
import test from "node:test";

import { parseWatchDataSnapshot } from "../../shared/watch-ui/snapshot.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";

// A real projection, so the fixture stays valid in every other respect and a
// failure here can only be about inputTargets.
const base = projectWatchDataSnapshot({
  generatedAt: new Date().toISOString(),
  sessions: [], tasks: [], notifications: [], approval: null, allowApproveAll: false,
});

function inputTargetsRejected(value: unknown): boolean {
  try { parseWatchDataSnapshot(value); return false; }
  catch (error) { return /inputTargets/.test((error as Error).message); }
}

test("the field is optional so firmware predating it is not stranded", () => {
  assert.ok(!inputTargetsRejected(base));
  assert.ok(!inputTargetsRejected({ ...base, inputTargets: undefined }));
});

test("a well-formed list is accepted", () => {
  assert.ok(!inputTargetsRejected({ ...base, inputTargets: ["codex", "window"] }));
  assert.ok(!inputTargetsRejected({ ...base, inputTargets: [] }));
});

test("a malformed list is refused rather than silently ignored", () => {
  // Silently dropping it would put the Watch back to guessing which targets
  // work, which is exactly the defect this field exists to remove.
  assert.ok(inputTargetsRejected({ ...base, inputTargets: "codex" }), "a bare string is not a list");
  assert.ok(inputTargetsRejected({ ...base, inputTargets: [""] }), "an empty provider name is unusable");
  assert.ok(inputTargetsRejected({ ...base, inputTargets: [1, 2] }), "targets must be names");
  assert.ok(inputTargetsRejected({ ...base, inputTargets: new Array(9).fill("codex") }), "bounded length");
});
