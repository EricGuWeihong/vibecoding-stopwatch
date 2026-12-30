import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/**
 * Review-gate scopes.
 *
 * full    - every Node test and every host fixture, plus both firmware builds
 *           (the behaviour before scopes existed).
 * feature - tests affected by the change set plus a fixed core regression set.
 * change  - only tests affected by the change set; refused for high-risk paths.
 *
 * Selection is static and deliberately conservative: anything that cannot be
 * resolved counts as affected, so a selection bug over-tests instead of
 * silently skipping a test.
 */
export type GateScope = "full" | "feature" | "change";
export const GATE_SCOPES: readonly GateScope[] = ["full", "feature", "change"];

export interface GateScopeArguments {
  readonly scope: GateScope;
  readonly base?: string;
}

export function parseGateScopeArguments(argv: readonly string[], command: string): GateScopeArguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== "--scope" && argument !== "--base") {
      throw new Error(`${command}: unknown argument ${argument} (expected --scope full|feature|change [--base <git ref>])`);
    }
    if (values.has(argument)) throw new Error(`${command}: duplicate ${argument}`);
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("-")) {
      throw new Error(`${command}: ${argument} requires a value`);
    }
    values.set(argument, value);
    index += 1;
  }
  const scope = values.get("--scope") ?? "full";
  if (!(GATE_SCOPES as readonly string[]).includes(scope)) {
    throw new Error(`${command}: --scope must be one of ${GATE_SCOPES.join("|")}`);
  }
  const base = values.get("--base");
  if (scope === "full" && base !== undefined) throw new Error(`${command}: --base is not used by --scope full`);
  if (scope !== "full" && base === undefined) throw new Error(`${command}: --scope ${scope} requires --base <git ref>`);
  return base === undefined ? { scope: scope as GateScope } : { scope: scope as GateScope, base };
}

// ---------------------------------------------------------------------------
// Change set
// ---------------------------------------------------------------------------

export interface GitResult { readonly status: number; readonly stdout: string; readonly stderr: string }
export type GitRunner = (args: readonly string[]) => Promise<GitResult>;

export function createGitRunner(cwd: string): GitRunner {
  return (args) => new Promise((resolvePromise) => {
    execFile("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const status = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : -1) : 0;
        resolvePromise({ status, stdout: String(stdout), stderr: String(stderr) });
      });
  });
}

function nulList(output: string): string[] {
  return output.split("\0").map((path) => path.trim().replaceAll("\\", "/")).filter(Boolean);
}

export interface ChangeSet {
  readonly baseSha: string;
  readonly files: readonly string[];
}

/** Committed changes since `base` plus staged, unstaged and untracked files. */
export async function collectChangeSet(git: GitRunner, base: string): Promise<ChangeSet> {
  const resolved = await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  const baseSha = resolved.stdout.trim();
  if (resolved.status !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(baseSha)) {
    throw new Error(`Cannot resolve --base ${base} to a commit`);
  }
  const ancestor = await git(["merge-base", "--is-ancestor", baseSha, "HEAD"]);
  if (ancestor.status === 1) throw new Error(`--base ${base} (${baseSha}) is not an ancestor of HEAD`);
  if (ancestor.status !== 0) throw new Error(`Cannot check whether --base ${base} is an ancestor of HEAD: ${ancestor.stderr.trim()}`);
  const runs = [
    ["diff", "--name-only", "--no-renames", "-z", `${baseSha}...HEAD`],
    ["diff", "--name-only", "--no-renames", "-z", "HEAD"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ];
  const files = new Set<string>();
  for (const args of runs) {
    const result = await git(args);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    for (const path of nulList(result.stdout)) files.add(path);
  }
  return { baseSha, files: [...files].sort() };
}

// ---------------------------------------------------------------------------
// Guard rails
// ---------------------------------------------------------------------------

const HIGH_RISK_BASENAMES = [
  /^watch_bridge_envelope/u, /^watch_bridge_canonical/u, /^watch_bridge_state/u, /^watch_bridge_ble/u,
  /^watch_bridge_receiver/u, /^sdkconfig/u, /^partitions/u, /^CMakeLists\.txt$/u, /^idf_component\.yml$/u,
  /^dependencies\.lock$/u,
];
const HIGH_RISK_PREFIXES = ["shared/watch-ui/", "bridge/src/protocol/", "bridge/src/firmware/"];
const HIGH_RISK_SEGMENTS = ["managed_components", "patches"];

/** Paths where a single-point fix can break the watch link or the gate itself. */
export function isHighRiskPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  const name = basename(normalized);
  if (HIGH_RISK_BASENAMES.some((pattern) => pattern.test(name))) return true;
  if (HIGH_RISK_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  const segments = normalized.split("/").slice(0, -1);
  return segments.some((segment) => HIGH_RISK_SEGMENTS.includes(segment));
}

const CODE_EXTENSION = /\.(?:ts|mts|cts|mjs|cjs|js)$/u;

function isBridgeOrSharedCode(path: string): boolean {
  return (path.startsWith("bridge/") || path.startsWith("shared/")) && CODE_EXTENSION.test(path);
}

/** Repository-wide inputs that can change the behaviour of every Node test. */
const GLOBAL_NODE_INPUTS = [/^package\.json$/u, /^pnpm-lock\.yaml$/u, /^pnpm-workspace\.yaml$/u, /^tsconfig[^/]*\.json$/u,
  /^\.npmrc$/u, /^bridge\/package\.json$/u];

// ---------------------------------------------------------------------------
// Core regression set (feature scope)
// ---------------------------------------------------------------------------

/**
 * Node tests that always run in feature scope. They cover the behaviour a new
 * feature most easily breaks without touching it directly:
 * - protocol and snapshots: the watch only accepts byte-exact canonical
 *   snapshots and envelopes; a drift there is a silent "snapshot rejected".
 * - BLE transport: the only link the user's watch has.
 * - firmware safety and flashing tools: the guards that keep a bad image off
 *   the device.
 * - pairing and device registry: losing them means re-pairing over USB.
 */
export const CORE_NODE_TEST_GROUPS: readonly { readonly reason: string; readonly patterns: readonly RegExp[] }[] = [
  { reason: "protocol-and-snapshot", patterns: [/^watch-command\./u, /snapshot/u, /canonical/u, /^bridge-envelope\./u,
    /^watch-exchange-service\./u, /^watch-data-snapshot\./u] },
  { reason: "ble-transport", patterns: [/^ble-/u, /^native-ble-adapter\./u, /transport/u] },
  { reason: "firmware-safety-and-flash", patterns: [/^firmware-safety\./u, /^ble-hil-safety\./u, /^flash-/u, /^backup/u,
    /^idf-toolchain-paths\./u, /^managed-component/u] },
  { reason: "pairing-and-device-registry", patterns: [/^pair/u, /^device-registry/u] },
];

/**
 * Host fixtures that always run in feature scope: watch state parsing,
 * canonical JSON, BLE fragment reassembly, transport lifecycle/policy, the
 * daily quota arc, and the command payload that carries every watch reply.
 */
export const CORE_HOST_FIXTURES: readonly string[] = [
  "state-test", "canonical-test", "bridge-fragment-test", "transport-lifecycle-test", "transport-policy-test",
  "quota-daily-test", "command-payload-test",
];

export function coreNodeTests(testFiles: readonly string[]): string[] {
  return testFiles.filter((file) => {
    const name = basename(file);
    return CORE_NODE_TEST_GROUPS.some((group) => group.patterns.some((pattern) => pattern.test(name)));
  });
}

// ---------------------------------------------------------------------------
// Node test selection (static import graph + string fallback)
// ---------------------------------------------------------------------------

const STATIC_IMPORT = /\b(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"'\n]+)["']/gu;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"'\n]+)["']/gu;
const URL_REFERENCE = /\bnew\s+URL\s*\(\s*["']([^"'\n]+)["']\s*,\s*import\.meta\.url/gu;
const NON_LITERAL_IMPORT = /\bimport\s*\(\s*(?!["'\s])/u;
const EXTENSION_GLOB = /\*\.([A-Za-z0-9]+)\b/gu;

interface ModuleFacts {
  readonly dependencies: readonly string[];
  readonly unresolved: readonly string[];
  readonly nonLiteralImport: boolean;
  readonly text: string;
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

async function resolveRelative(from: string, specifier: string): Promise<string | undefined> {
  const target = resolve(dirname(from), specifier);
  const candidates = [target, `${target}.ts`, `${target}.mts`, `${target}.mjs`, `${target}.js`,
    ...(target.endsWith(".js") ? [`${target.slice(0, -3)}.ts`] : []),
    join(target, "index.ts"), join(target, "index.js")];
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  return undefined;
}

export function repoPath(root: string, absolute: string): string {
  return relative(root, absolute).split(sep).join("/");
}

const key = (path: string): string => path.replaceAll("\\", "/").toLowerCase();

function mentions(text: string, path: string): boolean {
  if (text.includes(path) || text.includes(path.replaceAll("/", "\\\\")) || text.includes(path.replaceAll("/", "\\"))) {
    return true;
  }
  const name = basename(path);
  let index = text.indexOf(name);
  while (index >= 0) {
    const before = index === 0 ? "" : text[index - 1];
    const after = text[index + name.length] ?? "";
    if (!/[\w.-]/u.test(before) && !/[\w-]/u.test(after)) return true;
    index = text.indexOf(name, index + 1);
  }
  return false;
}

function globMatches(text: string, path: string): boolean {
  for (const match of text.matchAll(EXTENSION_GLOB)) {
    if (path.toLowerCase().endsWith(`.${match[1].toLowerCase()}`)) return true;
  }
  return false;
}

export interface NodeTestSelection {
  /** Repo-relative test paths that are affected by the change set. */
  readonly affected: readonly string[];
  /** Why each affected test was chosen (first reason found). */
  readonly reasons: ReadonlyMap<string, string>;
}

/**
 * Selects the Node tests affected by `changed` (repo-relative POSIX paths).
 * A test is affected when it or a transitive relative import changed, when a
 * test-side file mentions a changed path or file name (tests that read
 * firmware sources or spawn helper scripts), when it globs an extension that a
 * changed file has, or when its imports cannot be fully resolved.
 */
export async function selectAffectedNodeTests(
  root: string,
  testFiles: readonly string[],
  changed: readonly string[],
): Promise<NodeTestSelection> {
  const changedKeys = new Set(changed.map(key));
  const facts = new Map<string, Promise<ModuleFacts | undefined>>();
  const load = (absolute: string): Promise<ModuleFacts | undefined> => {
    const id = key(absolute);
    let pending = facts.get(id);
    if (!pending) {
      pending = (async () => {
        let text: string;
        try { text = await readFile(absolute, "utf8"); } catch { return undefined; }
        if (!CODE_EXTENSION.test(absolute)) return { dependencies: [], unresolved: [], nonLiteralImport: false, text };
        const specifiers = new Set<string>();
        for (const pattern of [STATIC_IMPORT, DYNAMIC_IMPORT, URL_REFERENCE]) {
          for (const match of text.matchAll(pattern)) if (match[1].startsWith(".")) specifiers.add(match[1]);
        }
        const dependencies: string[] = [];
        const unresolved: string[] = [];
        for (const specifier of specifiers) {
          const target = await resolveRelative(absolute, specifier);
          if (target) dependencies.push(target); else unresolved.push(specifier);
        }
        return { dependencies, unresolved, nonLiteralImport: NON_LITERAL_IMPORT.test(text), text };
      })();
      facts.set(id, pending);
    }
    return pending;
  };

  const globalInput = changed.find((path) => GLOBAL_NODE_INPUTS.some((pattern) => pattern.test(path)));
  const testRoot = `${key(join(root, "bridge", "test"))}/`;
  const affected: string[] = [];
  const reasons = new Map<string, string>();
  for (const testFile of testFiles) {
    let reason: string | undefined = globalInput ? `global input ${globalInput}` : undefined;
    const visited = new Set<string>();
    const stack = [resolve(root, testFile)];
    while (!reason && stack.length > 0) {
      const current = stack.pop()!;
      const id = key(current);
      if (visited.has(id)) continue;
      visited.add(id);
      const relativePath = repoPath(root, current);
      if (changedKeys.has(key(relativePath))) { reason = `depends on ${relativePath}`; break; }
      const module = await load(current);
      if (!module) { reason = `cannot read ${relativePath}`; break; }
      if (module.unresolved.length > 0) { reason = `unresolved import ${module.unresolved[0]} in ${relativePath}`; break; }
      if (module.nonLiteralImport) { reason = `non-literal dynamic import in ${relativePath}`; break; }
      if (`${key(dirname(current))}/`.startsWith(testRoot)) {
        const mentioned = changed.find((path) => mentions(module.text, path));
        if (mentioned) { reason = `${relativePath} mentions ${mentioned}`; break; }
        const globbed = changed.find((path) => globMatches(module.text, path));
        if (globbed) { reason = `${relativePath} globs ${globbed}`; break; }
      }
      stack.push(...module.dependencies);
    }
    if (reason) {
      affected.push(testFile);
      reasons.set(testFile, reason);
    }
  }
  return { affected, reasons };
}

// ---------------------------------------------------------------------------
// Host fixture selection (#include closure)
// ---------------------------------------------------------------------------

export interface HostFixtureDescriptor {
  readonly name: string;
  readonly includes?: readonly string[];
  readonly includesBeforeMain?: boolean;
  readonly sources: readonly string[];
}

export const HOST_FIXTURE_FORCED_INCLUDE = "tests/msvc_host_compat.h";
const INCLUDE = /^[ \t]*#[ \t]*include[ \t]*([<"])([^>"\n]+)[>"]/gmu;
/** Not tracked by this repository, so git never reports a change inside them. */
const UNTRACKED_FIRMWARE_ROOTS = new Set(["components", "managed_components", "build"]);

/** Firmware-relative files (sources, forced include and local headers) compiled into one fixture. */
export async function hostFixtureInputs(firmwareRoot: string, fixture: HostFixtureDescriptor): Promise<string[]> {
  const includeDirectories = (fixture.includesBeforeMain
    ? [...(fixture.includes ?? []), "main"] : ["main", ...(fixture.includes ?? [])])
    .filter((path) => !path.startsWith("$IDF/")).map((path) => join(firmwareRoot, path));
  const seen = new Set<string>();
  const inputs: string[] = [];
  const queue = [...fixture.sources.filter((path) => !path.startsWith("$IDF/")), HOST_FIXTURE_FORCED_INCLUDE]
    .map((path) => join(firmwareRoot, path));
  while (queue.length > 0) {
    const current = queue.shift()!;
    const id = key(current);
    if (seen.has(id)) continue;
    seen.add(id);
    const firmwareRelative = repoPath(firmwareRoot, current);
    if (firmwareRelative.startsWith("..") || UNTRACKED_FIRMWARE_ROOTS.has(firmwareRelative.split("/")[0])) continue;
    inputs.push(firmwareRelative);
    let text: string;
    try { text = await readFile(current, "utf8"); } catch { continue; }
    for (const match of text.matchAll(INCLUDE)) {
      const searchPath = match[1] === "\"" ? [dirname(current), ...includeDirectories] : includeDirectories;
      for (const directory of searchPath) {
        const candidate = join(directory, match[2]);
        if (await isFile(candidate)) { queue.push(candidate); break; }
      }
    }
  }
  return inputs;
}

export async function selectAffectedFixtures(
  firmwareRoot: string,
  firmwarePrefix: string,
  fixtures: readonly HostFixtureDescriptor[],
  changed: readonly string[],
): Promise<string[]> {
  const prefix = `${key(firmwarePrefix).replace(/\/+$/u, "")}/`;
  const changedKeys = new Set(changed.map(key));
  const selected: string[] = [];
  for (const fixture of fixtures) {
    const inputs = await hostFixtureInputs(firmwareRoot, fixture);
    if (inputs.some((path) => changedKeys.has(prefix + key(path)))) selected.push(fixture.name);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** The file that defines the fixture list; changing it can change any fixture. */
export const HOST_FIXTURE_DEFINITION = "bridge/src/firmware/run-host-fixtures.ts";
export const FIRMWARE_PREFIX = "firmware/vibecoding-stopwatch";

export interface GatePlan {
  readonly scope: GateScope;
  readonly baseSha: string | null;
  readonly changedFiles: readonly string[];
  readonly testFiles: readonly string[];
  readonly totalTestFiles: number;
  readonly affectedTestFiles: readonly string[];
  readonly testReasons: ReadonlyMap<string, string>;
  readonly fixtures: readonly string[];
  readonly totalFixtures: number;
  /** True when every fixture runs, so the runner needs no --only list. */
  readonly allFixtures: boolean;
}

export interface PlanGateScopeOptions {
  readonly root: string;
  readonly arguments: GateScopeArguments;
  readonly testFiles: readonly string[];
  readonly fixtures: readonly HostFixtureDescriptor[];
  readonly git: GitRunner;
}

export async function planGateScope(options: PlanGateScopeOptions): Promise<GatePlan> {
  const { root, arguments: args, testFiles, fixtures, git } = options;
  const fixtureNames = fixtures.map((fixture) => fixture.name);
  if (testFiles.length === 0 || fixtureNames.length === 0) throw new Error("Gate has no Node tests or host fixtures to choose from");
  if (args.scope === "full") {
    return { scope: "full", baseSha: null, changedFiles: [], testFiles: [...testFiles], totalTestFiles: testFiles.length,
      affectedTestFiles: [...testFiles], testReasons: new Map(), fixtures: fixtureNames, totalFixtures: fixtureNames.length,
      allFixtures: true };
  }
  const changes = await collectChangeSet(git, args.base!);
  if (changes.files.length === 0) {
    throw new Error(`No changes since ${args.base} (${changes.baseSha}); --scope ${args.scope} has nothing to review. ` +
      "Use --scope full to re-review an unchanged tree.");
  }
  if (args.scope === "change") {
    const risky = changes.files.filter(isHighRiskPath);
    if (risky.length > 0) {
      throw new Error(`--scope change refused: high-risk paths changed (${risky.slice(0, 8).join(", ")}` +
        `${risky.length > 8 ? `, +${risky.length - 8} more` : ""}). Use --scope feature or --scope full.`);
    }
  }
  const nodeSelection = await selectAffectedNodeTests(root, testFiles, changes.files);
  const code = changes.files.filter(isBridgeOrSharedCode);
  if (nodeSelection.affected.length === 0 && code.length > 0) {
    throw new Error(`Bridge/shared code changed (${code.slice(0, 5).join(", ")}) but no Node test was selected; ` +
      "the selection is not trusted. Use --scope full.");
  }
  const affectedFixtures = changes.files.some((path) => key(path) === key(HOST_FIXTURE_DEFINITION))
    ? fixtureNames
    : await selectAffectedFixtures(join(root, FIRMWARE_PREFIX), FIRMWARE_PREFIX, fixtures, changes.files);
  let selectedTests = new Set(nodeSelection.affected);
  let selectedFixtures = new Set(affectedFixtures);
  if (args.scope === "feature") {
    const core = coreNodeTests(testFiles);
    if (core.length === 0) throw new Error("Core regression set matched no Node tests");
    const missing = CORE_HOST_FIXTURES.filter((name) => !fixtureNames.includes(name));
    if (missing.length > 0) throw new Error(`Core host fixtures are not defined: ${missing.join(", ")}`);
    selectedTests = new Set([...selectedTests, ...core]);
    selectedFixtures = new Set([...selectedFixtures, ...CORE_HOST_FIXTURES]);
  }
  const orderedFixtures = fixtureNames.filter((name) => selectedFixtures.has(name));
  return {
    scope: args.scope, baseSha: changes.baseSha, changedFiles: changes.files,
    testFiles: testFiles.filter((file) => selectedTests.has(file)), totalTestFiles: testFiles.length,
    affectedTestFiles: nodeSelection.affected, testReasons: nodeSelection.reasons,
    fixtures: orderedFixtures, totalFixtures: fixtureNames.length,
    allFixtures: orderedFixtures.length === fixtureNames.length,
  };
}

export function formatGateSummary(plan: GatePlan, automatedTests: number, hostFixtures: number): string {
  const lines = [
    `SCOPE ${plan.scope} BASE ${plan.baseSha ?? "-"} TESTS ${automatedTests} (files ${plan.testFiles.length}/${plan.totalTestFiles}) ` +
      `FIXTURES ${hostFixtures}/${plan.totalFixtures}`,
  ];
  if (plan.scope === "full") {
    lines.push(`SELECTED_TESTS all (${plan.testFiles.length})`, `SELECTED_FIXTURES all (${plan.fixtures.length})`);
  } else {
    lines.push(`CHANGED ${plan.changedFiles.length}: ${plan.changedFiles.slice(0, 12).join(" ")}${plan.changedFiles.length > 12 ? " ..." : ""}`);
    lines.push(`SELECTED_TESTS ${plan.testFiles.length}: ${plan.testFiles.map((file) => basename(file).replace(/\.test\.ts$/u, "")).join(" ") || "-"}`);
    lines.push(`SELECTED_FIXTURES ${plan.fixtures.length}: ${plan.fixtures.join(" ") || "-"}`);
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Manifest record
// ---------------------------------------------------------------------------

export interface GateScopeRecord {
  readonly testScope: GateScope;
  readonly testBase: string | null;
  readonly selectedTestFiles: number;
  readonly selectedFixtures: number;
}

export function gateScopeRecord(plan: GatePlan): GateScopeRecord {
  return { testScope: plan.scope, testBase: plan.baseSha, selectedTestFiles: plan.testFiles.length,
    selectedFixtures: plan.fixtures.length };
}

/** Type check for the four scope keys; returns false instead of throwing. */
export function hasGateScopeRecordTypes(record: Record<string, unknown>): boolean {
  return (GATE_SCOPES as readonly unknown[]).includes(record.testScope) &&
    (record.testBase === null || typeof record.testBase === "string") &&
    Number.isSafeInteger(record.selectedTestFiles) && Number.isSafeInteger(record.selectedFixtures);
}

/**
 * Semantic check shared by both manifests. Returns the violations (empty when
 * the record is consistent with the counts the gate actually ran).
 */
export function gateScopeRecordViolations(record: GateScopeRecord, automatedTests: number, hostFixtures: number): string[] {
  const violations: string[] = [];
  if (record.testScope === "full") {
    if (record.testBase !== null) violations.push("full-scope-has-base");
  } else if (typeof record.testBase !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(record.testBase)) {
    violations.push("scoped-review-without-base-sha");
  }
  if (record.selectedTestFiles < 0 || record.selectedFixtures < 0 || automatedTests < 0 || hostFixtures < 0) {
    violations.push("negative-count");
  }
  if (record.selectedFixtures !== hostFixtures) violations.push("fixture-count-mismatch");
  if ((record.selectedTestFiles === 0) !== (automatedTests === 0)) violations.push("test-count-mismatch");
  if (record.testScope !== "change" && (record.selectedTestFiles < 1 || automatedTests < 1 ||
      record.selectedFixtures < 1 || hostFixtures < 1)) {
    violations.push("tests-not-run");
  }
  return violations;
}
