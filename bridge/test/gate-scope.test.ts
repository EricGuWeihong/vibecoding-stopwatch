import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CORE_HOST_FIXTURES,
  CORE_NODE_TEST_GROUPS,
  collectChangeSet,
  coreNodeTests,
  formatGateSummary,
  gateScopeRecordViolations,
  hostFixtureInputs,
  isHighRiskPath,
  parseGateScopeArguments,
  planGateScope,
  selectAffectedFixtures,
  selectAffectedNodeTests,
  type GitResult,
  type GitRunner,
  type HostFixtureDescriptor,
} from "../src/firmware/gate-scope.ts";
import { FIXTURES, parseHostFixtureArguments } from "../src/firmware/run-host-fixtures.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BASE_SHA = "1".repeat(40);

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gate-scope-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

function fakeGit(changed: readonly string[], options: { ancestor?: number; resolves?: boolean; untracked?: readonly string[] } = {}) {
  const calls: string[] = [];
  const git: GitRunner = async (args): Promise<GitResult> => {
    calls.push(args.join(" "));
    const ok = (stdout: string): GitResult => ({ status: 0, stdout, stderr: "" });
    if (args[0] === "rev-parse") return options.resolves === false ? { status: 1, stdout: "", stderr: "" } : ok(`${BASE_SHA}\n`);
    if (args[0] === "merge-base") return { status: options.ancestor ?? 0, stdout: "", stderr: "" };
    if (args[0] === "diff" && args.at(-1) === "HEAD") return ok("");
    if (args[0] === "diff") return ok(changed.map((path) => `${path}\0`).join(""));
    if (args[0] === "ls-files") return ok((options.untracked ?? []).map((path) => `${path}\0`).join(""));
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

// --- arguments -------------------------------------------------------------

test("gate scope arguments default to full and parse strictly", () => {
  assert.deepEqual(parseGateScopeArguments([], "gate"), { scope: "full" });
  assert.deepEqual(parseGateScopeArguments(["--scope", "full"], "gate"), { scope: "full" });
  assert.deepEqual(parseGateScopeArguments(["--scope", "change", "--base", "HEAD~1"], "gate"),
    { scope: "change", base: "HEAD~1" });
  assert.deepEqual(parseGateScopeArguments(["--base", "main", "--scope", "feature"], "gate"),
    { scope: "feature", base: "main" });
  assert.throws(() => parseGateScopeArguments(["--scope", "quick"], "gate"), /one of full\|feature\|change/u);
  assert.throws(() => parseGateScopeArguments(["--scope", "change"], "gate"), /requires --base/u);
  assert.throws(() => parseGateScopeArguments(["--scope", "full", "--base", "HEAD~1"], "gate"), /not used/u);
  assert.throws(() => parseGateScopeArguments(["--scope", "change", "--scope", "full"], "gate"), /duplicate/u);
  assert.throws(() => parseGateScopeArguments(["--scope"], "gate"), /requires a value/u);
  assert.throws(() => parseGateScopeArguments(["--scope", "change", "--base", "--upload-pack=x"], "gate"), /requires a value/u);
  assert.throws(() => parseGateScopeArguments(["--fast"], "gate"), /unknown argument/u);
  assert.throws(() => parseGateScopeArguments(["--scope=change"], "gate"), /unknown argument/u);
});

test("host fixture runner accepts --only with known, unique names", () => {
  assert.equal(parseHostFixtureArguments([]).length, FIXTURES.length);
  assert.deepEqual(parseHostFixtureArguments(["--only", "canonical-test,state-test"]).map((fixture) => fixture.name),
    ["state-test", "canonical-test"]);
  assert.throws(() => parseHostFixtureArguments(["--only", "nope-test"]), /Unknown host fixtures: nope-test/u);
  assert.throws(() => parseHostFixtureArguments(["--only", "state-test,state-test"]), /twice/u);
  assert.throws(() => parseHostFixtureArguments(["--only", "state-test,"]), /comma-separated/u);
  assert.throws(() => parseHostFixtureArguments(["--only"]), /accepts only/u);
  assert.throws(() => parseHostFixtureArguments(["state-test"]), /accepts only/u);
});

// --- change set and guard rails ---------------------------------------------

test("change set unions committed, working-tree and untracked files", async () => {
  const { git, calls } = fakeGit(["bridge/src/a.ts", "docs/x.md"], { untracked: ["bridge/test/new.test.ts"] });
  const changes = await collectChangeSet(git, "HEAD~1");
  assert.equal(changes.baseSha, BASE_SHA);
  assert.deepEqual(changes.files, ["bridge/src/a.ts", "bridge/test/new.test.ts", "docs/x.md"]);
  assert.ok(calls.includes(`diff --name-only --no-renames -z ${BASE_SHA}...HEAD`));
  assert.ok(calls.includes(`merge-base --is-ancestor ${BASE_SHA} HEAD`));
});

test("change set rejects an unresolvable base and a base that is not an ancestor", async () => {
  await assert.rejects(collectChangeSet(fakeGit([], { resolves: false }).git, "nope"), /Cannot resolve --base nope/u);
  await assert.rejects(collectChangeSet(fakeGit([], { ancestor: 1 }).git, "other"), /not an ancestor of HEAD/u);
  await assert.rejects(collectChangeSet(fakeGit([], { ancestor: 128 }).git, "other"), /Cannot check/u);
});

test("high-risk paths cover protocol, gate tooling and build configuration", () => {
  for (const path of [
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_envelope.cpp",
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_canonical.h",
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_state.cpp",
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_ble.cpp",
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_receiver.cpp",
    "shared/watch-ui/snapshot.ts", "bridge/src/protocol/envelope.ts", "bridge/src/firmware/gate-scope.ts",
    "firmware/vibecoding-stopwatch/sdkconfig.defaults", "firmware/vibecoding-stopwatch/partitions.csv",
    "firmware/vibecoding-stopwatch/main/CMakeLists.txt", "firmware/vibecoding-stopwatch/main/idf_component.yml",
    "firmware/vibecoding-stopwatch/dependencies.lock",
    "firmware/vibecoding-stopwatch/managed_components/espressif__esp_codec_dev/CHECKSUMS.json",
    "firmware/vibecoding-stopwatch/patches/lvgl.override.json",
  ]) assert.equal(isHighRiskPath(path), true, path);
  for (const path of [
    "bridge/src/transport/native-ble-adapter.ts", "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/app_vibe_coding.cpp",
    "docs/development/firmware-gate-scopes.md", "bridge/test/firmware-safety.test.ts", "shared/other/x.ts",
  ]) assert.equal(isHighRiskPath(path), false, path);
});

// --- Node test selection -----------------------------------------------------

const NODE_TREE = {
  "bridge/src/a.ts": `import { b } from "./b.ts";\nexport const a = b;\n`,
  "bridge/src/b.ts": `export const b = 1;\n`,
  "bridge/src/c.ts": `export * from "../../shared/s.ts";\n`,
  "shared/s.ts": `export const s = 1;\n`,
  "bridge/src/lazy.ts": `export async function load() { return import("./late.ts"); }\n`,
  "bridge/src/late.ts": `export const late = 1;\n`,
  "bridge/src/unused.ts": `export const unused = 1;\n`,
  "bridge/test/helpers/spawned.mjs": `process.exit(0);\n`,
  "bridge/test/a.test.ts": `import {\n  a,\n} from "../src/a.ts";\nimport type { X } from "node:test";\n`,
  "bridge/test/c.test.ts": `import { s } from "../src/c.ts";\n`,
  "bridge/test/lazy.test.ts": `import { load } from "../src/lazy.ts";\n`,
  "bridge/test/reads.test.ts": `const source = "firmware/vibecoding-stopwatch/main/app.cpp";\n`,
  "bridge/test/spawn.test.ts": `const helper = new URL("./helpers/spawned.mjs", import.meta.url);\n`,
  "bridge/test/names.test.ts": `join("main", "watch_ui.cpp");\nconst other = "ui-state.ts";\n`,
  "bridge/test/docs.test.ts": `globSync("**/*.md");\n`,
  "bridge/test/plain.test.ts": `import assert from "node:assert/strict";\n`,
};
const NODE_TESTS = Object.keys(NODE_TREE).filter((path) => path.endsWith(".test.ts")).sort();

test("Node selection follows the transitive relative import graph", async (t) => {
  const root = await tree(NODE_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const pick = async (changed: string[]) => (await selectAffectedNodeTests(root, NODE_TESTS, changed)).affected;
  assert.deepEqual(await pick(["bridge/src/b.ts"]), ["bridge/test/a.test.ts"]);
  assert.deepEqual(await pick(["shared/s.ts"]), ["bridge/test/c.test.ts"]);
  assert.deepEqual(await pick(["bridge/src/late.ts"]), ["bridge/test/lazy.test.ts"]);
  assert.deepEqual(await pick(["bridge/test/helpers/spawned.mjs"]), ["bridge/test/spawn.test.ts"]);
  assert.deepEqual(await pick(["bridge/test/plain.test.ts"]), ["bridge/test/plain.test.ts"]);
  assert.deepEqual(await pick(["bridge/src/unused.ts"]), []);
});

test("Node selection falls back to path, file-name and glob mentions in tests", async (t) => {
  const root = await tree(NODE_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const pick = async (changed: string[]) => (await selectAffectedNodeTests(root, NODE_TESTS, changed)).affected;
  assert.deepEqual(await pick(["firmware/vibecoding-stopwatch/main/app.cpp"]), ["bridge/test/reads.test.ts"]);
  assert.deepEqual(await pick(["firmware/vibecoding-stopwatch/main/watch_ui.cpp"]), ["bridge/test/names.test.ts"]);
  // "state.ts" only occurs inside "ui-state.ts", which is a different file.
  assert.deepEqual(await pick(["bridge/src/state.ts"]), []);
  assert.deepEqual(await pick(["docs/guide.md"]), ["bridge/test/docs.test.ts"]);
  const selection = await selectAffectedNodeTests(root, NODE_TESTS, ["package.json"]);
  assert.deepEqual(selection.affected, NODE_TESTS);
  assert.match(selection.reasons.get("bridge/test/plain.test.ts") ?? "", /global input package\.json/u);
});

test("Node selection treats unresolved or non-literal imports as affected", async (t) => {
  const root = await tree({
    "bridge/src/dynamic.ts": "export const load = (name: string) => import(name);\n",
    "bridge/test/missing.test.ts": `import { gone } from "../src/deleted.ts";\n`,
    "bridge/test/dynamic.test.ts": `import { load } from "../src/dynamic.ts";\n`,
    "bridge/test/plain.test.ts": "export {};\n",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const selection = await selectAffectedNodeTests(root,
    ["bridge/test/dynamic.test.ts", "bridge/test/missing.test.ts", "bridge/test/plain.test.ts"], ["docs/unrelated.txt"]);
  assert.deepEqual(selection.affected, ["bridge/test/dynamic.test.ts", "bridge/test/missing.test.ts"]);
  assert.match(selection.reasons.get("bridge/test/missing.test.ts") ?? "", /unresolved import \.\.\/src\/deleted\.ts/u);
  assert.match(selection.reasons.get("bridge/test/dynamic.test.ts") ?? "", /non-literal dynamic import/u);
});

// --- host fixture selection --------------------------------------------------

const FIRMWARE_TREE = {
  "firmware/fw/main/a.cpp": `#include "a.h"\n#include <vector>\n`,
  "firmware/fw/main/a.h": `#pragma once\n#include "sub/deep.h"\n#include "ArduinoJson.h"\n`,
  "firmware/fw/main/sub/deep.h": `#include "../leaf.h"\n`,
  "firmware/fw/main/leaf.h": "\n",
  "firmware/fw/main/b.cpp": `#include "vendor.h"\n`,
  "firmware/fw/vendor/vendor.h": "\n",
  "firmware/fw/components/ArduinoJson/src/ArduinoJson.h": "\n",
  "firmware/fw/tests/msvc_host_compat.h": "\n",
  "firmware/fw/tests/a_test.cpp": `#include "a.h"\n`,
  "firmware/fw/tests/b_test.cpp": "\n",
};
const FIXTURE_DEFINITIONS: readonly HostFixtureDescriptor[] = [
  { name: "a-test", includes: ["components/ArduinoJson/src"], sources: ["tests/a_test.cpp", "main/a.cpp"] },
  { name: "b-test", includes: ["vendor", "$IDF/components/esp_common/include"], includesBeforeMain: true,
    sources: ["tests/b_test.cpp", "main/b.cpp"] },
];

test("host fixture inputs follow local #include chains through main and fixture include paths", async (t) => {
  const root = await tree(FIRMWARE_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const firmware = join(root, "firmware/fw");
  assert.deepEqual((await hostFixtureInputs(firmware, FIXTURE_DEFINITIONS[0])).sort(), [
    "main/a.cpp", "main/a.h", "main/leaf.h", "main/sub/deep.h", "tests/a_test.cpp", "tests/msvc_host_compat.h",
  ]);
  assert.deepEqual((await hostFixtureInputs(firmware, FIXTURE_DEFINITIONS[1])).sort(), [
    "main/b.cpp", "tests/b_test.cpp", "tests/msvc_host_compat.h", "vendor/vendor.h",
  ]);
  const pick = (changed: string[]) => selectAffectedFixtures(firmware, "firmware/fw", FIXTURE_DEFINITIONS, changed);
  assert.deepEqual(await pick(["firmware/fw/main/leaf.h"]), ["a-test"]);
  assert.deepEqual(await pick(["firmware/fw/vendor/vendor.h"]), ["b-test"]);
  assert.deepEqual(await pick(["firmware/fw/tests/b_test.cpp"]), ["b-test"]);
  assert.deepEqual(await pick(["firmware/fw/tests/msvc_host_compat.h"]), ["a-test", "b-test"]);
  assert.deepEqual(await pick(["firmware/fw/main/other.cpp", "bridge/src/a.ts"]), []);
});

test("real host fixture definitions resolve their headers in this repository", async () => {
  const firmware = join(REPO, "firmware/vibecoding-stopwatch");
  const state = FIXTURES.find((fixture) => fixture.name === "state-test")!;
  const inputs = await hostFixtureInputs(firmware, state);
  assert.ok(inputs.includes("main/apps/app_vibe_coding/watch_bridge_state.h"), inputs.join(", "));
  const selected = await selectAffectedFixtures(firmware, "firmware/vibecoding-stopwatch", FIXTURES,
    ["firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_state.h"]);
  assert.ok(selected.includes("state-test") && selected.includes("quota-daily-test"), selected.join(", "));
  assert.ok(!selected.includes("base64-test"), selected.join(", "));
});

// --- core regression set -------------------------------------------------------

test("core regression set matches every group in the real test directory and defined fixtures", async () => {
  const testFiles = (await readdir(join(REPO, "bridge/test"))).filter((name) => name.endsWith(".test.ts"))
    .map((name) => `bridge/test/${name}`);
  for (const group of CORE_NODE_TEST_GROUPS) {
    assert.ok(coreNodeTests(testFiles).some((file) => group.patterns.some((pattern) => pattern.test(file.split("/").at(-1)!))),
      group.reason);
  }
  for (const required of ["watch-command", "firmware-safety", "ble-hil-safety", "native-ble-adapter", "pair-watch",
    "device-registry", "bridge-envelope", "watch-exchange-service"]) {
    assert.ok(coreNodeTests(testFiles).includes(`bridge/test/${required}.test.ts`), required);
  }
  assert.ok(!coreNodeTests(testFiles).includes("bridge/test/voice-smoke.test.ts"));
  const defined = FIXTURES.map((fixture) => fixture.name);
  for (const name of CORE_HOST_FIXTURES) assert.ok(defined.includes(name), name);
});

// --- plan ----------------------------------------------------------------------

const PLAN_TREE = {
  ...NODE_TREE,
  "bridge/test/watch-command.test.ts": "export {};\n",
  ...Object.fromEntries(Object.entries(FIRMWARE_TREE).map(([path, text]) => [path.replace("firmware/fw/", "firmware/vibecoding-stopwatch/"), text])),
};
const PLAN_TESTS = Object.keys(PLAN_TREE).filter((path) => path.endsWith(".test.ts")).sort();
const PLAN_FIXTURES: readonly HostFixtureDescriptor[] = [
  ...FIXTURE_DEFINITIONS,
  ...CORE_HOST_FIXTURES.map((name) => ({ name, sources: [`tests/${name}.cpp`] })),
];

test("full scope selects everything without consulting git", async () => {
  const { git, calls } = fakeGit([]);
  const plan = await planGateScope({ root: REPO, arguments: { scope: "full" }, testFiles: PLAN_TESTS,
    fixtures: PLAN_FIXTURES, git });
  assert.deepEqual(calls, []);
  assert.equal(plan.baseSha, null);
  assert.equal(plan.testFiles.length, PLAN_TESTS.length);
  assert.equal(plan.allFixtures, true);
  assert.match(formatGateSummary(plan, 900, plan.fixtures.length),
    new RegExp(`^SCOPE full BASE - TESTS 900 \\(files ${PLAN_TESTS.length}/${PLAN_TESTS.length}\\) FIXTURES ${PLAN_FIXTURES.length}/${PLAN_FIXTURES.length}$`, "mu"));
});

test("change scope runs only affected tests and fixtures", async (t) => {
  const root = await tree(PLAN_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = await planGateScope({ root, arguments: { scope: "change", base: "HEAD~1" }, testFiles: PLAN_TESTS,
    fixtures: PLAN_FIXTURES, git: fakeGit(["bridge/src/b.ts", "firmware/vibecoding-stopwatch/main/leaf.h"]).git });
  assert.equal(plan.baseSha, BASE_SHA);
  assert.deepEqual(plan.testFiles, ["bridge/test/a.test.ts"]);
  assert.deepEqual(plan.fixtures, ["a-test"]);
  assert.equal(plan.allFixtures, false);
  const summary = formatGateSummary(plan, 3, 1);
  assert.match(summary, new RegExp(`^SCOPE change BASE ${BASE_SHA} TESTS 3 \\(files 1/${PLAN_TESTS.length}\\) FIXTURES 1/${PLAN_FIXTURES.length}$`, "mu"));
  assert.match(summary, /^SELECTED_TESTS 1: a$/mu);
});

test("feature scope adds the core regression set to the affected selection", async (t) => {
  const root = await tree(PLAN_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = await planGateScope({ root, arguments: { scope: "feature", base: "HEAD~1" }, testFiles: PLAN_TESTS,
    fixtures: PLAN_FIXTURES, git: fakeGit(["bridge/src/b.ts"]).git });
  assert.deepEqual(plan.testFiles, ["bridge/test/a.test.ts", "bridge/test/watch-command.test.ts"]);
  assert.deepEqual(plan.fixtures, [...CORE_HOST_FIXTURES]);
  assert.deepEqual(plan.affectedTestFiles, ["bridge/test/a.test.ts"]);
});

test("a change to the fixture definitions selects every fixture", async (t) => {
  const root = await tree(PLAN_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = await planGateScope({ root, arguments: { scope: "feature", base: "HEAD~1" }, testFiles: PLAN_TESTS,
    fixtures: PLAN_FIXTURES, git: fakeGit(["bridge/src/firmware/run-host-fixtures.ts", "bridge/test/plain.test.ts"]).git });
  assert.equal(plan.fixtures.length, PLAN_FIXTURES.length);
  assert.equal(plan.allFixtures, true);
});

test("scope guard rails refuse empty, high-risk and untrusted selections", async (t) => {
  const root = await tree(PLAN_TREE);
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = (scope: "change" | "feature", changed: string[], options = {}) => planGateScope({ root,
    arguments: { scope, base: "HEAD~1" }, testFiles: PLAN_TESTS, fixtures: PLAN_FIXTURES, git: fakeGit(changed, options).git });
  await assert.rejects(plan("change", []), /nothing to review.*--scope full/u);
  await assert.rejects(plan("feature", []), /nothing to review/u);
  await assert.rejects(plan("change", ["bridge/src/b.ts", "bridge/src/firmware/review-firmware.ts"]),
    /--scope change refused: high-risk paths changed \(bridge\/src\/firmware\/review-firmware\.ts\)\. Use --scope feature or --scope full/u);
  await assert.rejects(plan("change", ["firmware/vibecoding-stopwatch/sdkconfig"]), /high-risk/u);
  // feature accepts high-risk paths: it adds the core regression set instead.
  assert.ok((await plan("feature", ["firmware/vibecoding-stopwatch/sdkconfig"])).testFiles.length > 0);
  await assert.rejects(plan("change", ["bridge/src/unused.ts"]), /no Node test was selected.*--scope full/u);
  await assert.rejects(plan("feature", ["bridge/src/unused.ts"]), /no Node test was selected/u);
  await assert.rejects(plan("change", ["bridge/src/b.ts"], { ancestor: 1 }), /not an ancestor/u);
  // Non-code changes may legitimately select nothing in change scope.
  const docsOnly = await plan("change", ["notes/readme.txt"]);
  assert.deepEqual([docsOnly.testFiles.length, docsOnly.fixtures.length], [0, 0]);
});

// --- manifest record -------------------------------------------------------------

test("scope record must agree with the counts the gate actually ran", () => {
  const full = { testScope: "full", testBase: null, selectedTestFiles: 125, selectedFixtures: 20 } as const;
  assert.deepEqual(gateScopeRecordViolations(full, 859, 20), []);
  assert.deepEqual(gateScopeRecordViolations(full, 859, 19), ["fixture-count-mismatch"]);
  assert.deepEqual(gateScopeRecordViolations({ ...full, testBase: BASE_SHA }, 859, 20), ["full-scope-has-base"]);
  const change = { testScope: "change", testBase: BASE_SHA, selectedTestFiles: 0, selectedFixtures: 0 } as const;
  assert.deepEqual(gateScopeRecordViolations(change, 0, 0), []);
  assert.deepEqual(gateScopeRecordViolations(change, 4, 0), ["test-count-mismatch"]);
  assert.deepEqual(gateScopeRecordViolations({ ...change, testBase: "HEAD~1" }, 0, 0), ["scoped-review-without-base-sha"]);
  assert.deepEqual(gateScopeRecordViolations({ ...change, testScope: "feature" }, 0, 0), ["tests-not-run"]);
});
