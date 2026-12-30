import { spawn } from "node:child_process";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "..", "..");
const statusPath = join(directory, "status.json");
const testDirectory = join(repository, "bridge", "test");
const testFiles = (await readdir(testDirectory))
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => join("bridge", "test", name));

// status.json is local and git-ignored; start from the checked-in example when it is missing.
let state = JSON.parse(await readFile(statusPath, "utf8")
  .catch(() => readFile(join(directory, "status.example.json"), "utf8")));
let passed = 0;
let failed = 0;
let skipped = 0;
let lastTest = "Starting";
let finalCounts = null;
let pendingWrite = Promise.resolve();
let timer = null;
const runStartedAt = new Date().toISOString();

async function replaceStatusFile(temporary) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rename(temporary, statusPath);
      return;
    } catch (error) {
      const retryable = process.platform === "win32" &&
        (error?.code === "EPERM" || error?.code === "EACCES");
      if (!retryable || attempt === 9) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25 * (attempt + 1)));
    }
  }
}

function persist() {
  const snapshot = JSON.stringify(state, null, 2) + "\n";
  pendingWrite = pendingWrite.then(async () => {
    const temporary = `${statusPath}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, snapshot, "utf8");
      await replaceStatusFile(temporary);
    } finally {
      await rm(temporary, { force: true });
    }
  });
  return pendingWrite;
}

function updateRun(status = "running") {
  const completed = passed + failed + skipped;
  const estimatedTotal = Math.max(Number(state.activeRun?.total ?? 0),
    Number(state.tests?.node?.passed ?? 0) + Number(state.tests?.node?.failed ?? 0) + Number(state.tests?.node?.skipped ?? 0),
    completed);
  state = {
    ...state,
    updatedAt: new Date().toISOString(),
    activeRun: {
      name: "Full Node offline suite",
      status,
      startedAt: runStartedAt,
      completed,
      total: estimatedTotal,
      passed,
      failed,
      skipped,
      lastTest,
    },
  };
  if (!timer) timer = setTimeout(() => { timer = null; void persist(); }, 200);
}

function consume(chunk) {
  process.stdout.write(chunk);
  for (const line of chunk.split(/\r?\n/u)) {
    if (line.startsWith("✔ ")) { passed += 1; lastTest = line.slice(2).replace(/ \([^)]*\)$/u, ""); }
    else if (line.startsWith("✖ ")) { failed += 1; lastTest = line.slice(2).replace(/ \([^)]*\)$/u, ""); }
    else if (line.startsWith("﹣ ")) { skipped += 1; lastTest = line.slice(2).replace(/ \([^)]*\)$/u, ""); }
    else {
      const summary = line.match(/^ℹ (pass|fail|skipped) (\d+)$/u);
      if (summary) {
        finalCounts ??= {};
        finalCounts[summary[1]] = Number(summary[2]);
      }
    }
  }
  updateRun();
}

updateRun();
await persist();
const child = spawn(process.execPath, ["--test", "--test-concurrency=1", ...testFiles], {
  cwd: repository,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", consume);
child.stderr.on("data", (chunk) => { process.stderr.write(chunk); });
const exitCode = await new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
if (timer) { clearTimeout(timer); timer = null; }
if (finalCounts?.pass !== undefined && finalCounts?.fail !== undefined && finalCounts?.skipped !== undefined) {
  passed = finalCounts.pass;
  failed = finalCounts.fail;
  skipped = finalCounts.skipped;
}
state = {
  ...state,
  updatedAt: new Date().toISOString(),
  tests: { ...state.tests, node: { passed, failed, skipped, exitCode } },
  activeRun: { ...state.activeRun, status: exitCode === 0 ? "passed" : "failed",
    completed: passed + failed + skipped, total: passed + failed + skipped,
    passed, failed, skipped, lastTest, finishedAt: new Date().toISOString() },
};
await persist();
process.exitCode = exitCode;
