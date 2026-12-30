import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseBackupFlashArguments, runFlashBackup } from "../src/firmware/backup-flash.ts";
import { BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES } from "../src/firmware/ble-memory-budget.ts";
import {
  defaultFlashBackupRoot,
  findLatestFlashBackupManifest,
  validateBackupForTarget,
  validateFlashBackupManifest,
} from "../src/firmware/flash-backup.ts";
import { runFlashReviewed } from "../src/firmware/flash-reviewed-firmware.ts";

// Locally administered example identities; no real device MAC belongs in tests.
const EXAMPLE_MAC = "02:00:00:00:00:01";
const OTHER_MAC = "02:00:00:00:00:02";

const NOW = new Date("2026-08-31T08:00:00.000Z");
const good = {
  version: 1,
  createdAt: "2026-08-31T07:50:00.000Z",
  targetMac: EXAMPLE_MAC,
  flashBytes: 0x1000000,
  flashSha256: "a".repeat(64),
  backupPath: "C:\\private\\watch-full-16mb.bin",
  toolVersion: "esptool 4.12.0",
};

test("backup manifest accepts only a fresh full-flash backup for the target", () => {
  assert.deepEqual(
    validateBackupForTarget(validateFlashBackupManifest(good, NOW), EXAMPLE_MAC, NOW),
    good,
  );
});

test("backup manifest rejects wrong size, MAC, hash and stale timestamp", () => {
  assert.throws(() => validateFlashBackupManifest({ ...good, flashBytes: 1 }, NOW), /size/u);
  assert.throws(() => validateBackupForTarget(validateFlashBackupManifest(good, NOW), OTHER_MAC, NOW), /MAC/u);
  assert.throws(() => validateFlashBackupManifest({ ...good, flashSha256: "x" }, NOW), /SHA/u);
  assert.throws(() => validateFlashBackupManifest({ ...good, createdAt: "2026-08-30T00:00:00.000Z" }, NOW), /fresh/u);
});

test("backup manifest rejects unsafe backup paths and timestamps", () => {
  assert.throws(() => validateFlashBackupManifest({ ...good, backupPath: "relative.bin" }, NOW), /absolute/u);
  assert.throws(() => validateFlashBackupManifest({ ...good, createdAt: "not-a-date" }, NOW), /timestamp/u);
  assert.throws(() => validateFlashBackupManifest({ ...good, createdAt: "2026-08-31T08:01:01.000Z" }, NOW), /future/u);
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FULL_BACKUP = Buffer.alloc(0x1000000);
const REVIEWED_PATH = "C:\\private\\candidate-" + "b".repeat(64) + ".bin";
const BACKUP_PATH = "C:\\private\\watch-full-16mb.bin";
const MANIFEST_PATH = "C:\\private\\firmware-manifest.json";
const BACKUP_MANIFEST_PATH = "C:\\private\\flash-backup-manifest.json";
const BACKUP_ROOT = "C:\\Users\\example\\AppData\\Local\\VibeCoding\\flash-backups";

test("backup accepts an explicit conservative serial baud", () => {
  assert.deepEqual(parseBackupFlashArguments([
    "--port", "COM11", "--baud", "230400",
  ]), {
    port: "COM11",
    baud: 230400,
  });
  assert.throws(() => parseBackupFlashArguments(["--port", "COM11", "--baud", "12345"]), /baud/u);
  assert.deepEqual(parseBackupFlashArguments(["--port", "COM11", "--backup-dir", "D:\\private-backups"]), {
    port: "COM11", baud: 460800, backupDirectory: "D:\\private-backups",
  });
  assert.throws(() => parseBackupFlashArguments(["--port", "COM11", "--backup-dir", "relative\\dir"]), /absolute/u);
});

test("default backup root is a per-user data directory outside any checkout", () => {
  assert.equal(defaultFlashBackupRoot({ platform: "win32", environment: { LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local" } }),
    "C:\\Users\\example\\AppData\\Local\\VibeCoding\\flash-backups");
  assert.throws(() => defaultFlashBackupRoot({ platform: "win32", environment: {} }), /LOCALAPPDATA/u);
  assert.equal(defaultFlashBackupRoot({ platform: "darwin", homeDirectory: "/Users/example", environment: {} }),
    "/Users/example/Library/Application Support/VibeCoding/flash-backups");
  assert.equal(defaultFlashBackupRoot({ platform: "linux", homeDirectory: "/home/example", environment: {} }),
    "/home/example/.local/share/vibecoding/flash-backups");
  assert.equal(defaultFlashBackupRoot({ platform: "linux", homeDirectory: "/home/example",
    environment: { XDG_DATA_HOME: "/data/example" } }), "/data/example/vibecoding/flash-backups");
});

function directoryEntries(names: readonly string[]) {
  return names.map((name) => ({ name, isDirectory: () => !name.endsWith(".txt") }));
}

test("latest backup discovery picks the newest timestamped backup directory only", async () => {
  const latest = await findLatestFlashBackupManifest(BACKUP_ROOT, async () => directoryEntries([
    "2026-08-30T07-00-00-000Z", "notes.txt", "2026-08-31T07-50-00-000Z", "scratch", "2026-08-29T23-59-59-999Z",
  ]));
  assert.match(latest, /2026-08-31T07-50-00-000Z[\\/]flash-backup-manifest\.json$/u);
  await assert.rejects(findLatestFlashBackupManifest(BACKUP_ROOT, async () => directoryEntries(["scratch"])),
    /firmware:backup/u);
  await assert.rejects(findLatestFlashBackupManifest(BACKUP_ROOT, async () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  }), /firmware:backup/u);
});

function standardManifest(scope: { readonly testScope: "full" | "feature"; readonly testBase: string | null } =
  { testScope: "full", testBase: null }) {
  const created = new Date();
  const binary = Buffer.from("standard candidate");
  const binarySha256 = createHash("sha256").update(binary).digest("hex");
  const reserveBytes = 0x4f0000 - binary.byteLength;
  return {
    manifest: JSON.stringify({
      version: 4, status: "passed", createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + 60 * 60 * 1000).toISOString(),
      appOffset: 0x20000, appPartitionBytes: 0x4f0000,
      binaryPath: `C:\\private\\candidate-${binarySha256}.bin`, binaryBytes: binary.byteLength, binarySha256,
      review: { profile: "standard-ble-runtime", automatedTests: 1, hostFixtures: 1, reserveBytes,
        bleStaticDiramDeltaBytes: 0, bleRuntimeDiramFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
        bleRequiredDiramFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
        ...scope, selectedTestFiles: 1, selectedFixtures: 1 },
    }),
    binary,
    binarySha256,
  };
}

/** The candidate the former BLE-less review wrote; this flasher must refuse it. */
function legacyVersion3Manifest() {
  const current = standardManifest();
  const parsed = JSON.parse(current.manifest);
  const { bleRuntimeDiramFreeBytes, ...review } = parsed.review;
  return { ...current, manifest: JSON.stringify({ ...parsed, version: 3,
    review: { ...review, profile: "stable-no-ble-runtime", bleProbeDiramFreeBytes: bleRuntimeDiramFreeBytes } }) };
}

const reviewedManifest = () => standardManifest({ testScope: "feature", testBase: "e".repeat(40) });

function backupManifest(sha256: string, targetMac = EXAMPLE_MAC) {
  return JSON.stringify({
    version: 1, createdAt: new Date().toISOString(), targetMac,
    flashBytes: 0x1000000, flashSha256: sha256, backupPath: BACKUP_PATH, toolVersion: "esptool 4.12.0",
  });
}

function flashDependencies(files: ReadonlyMap<string, string | Buffer>, chipMac?: string) {
  const reads: string[] = [];
  const commands: string[][] = [];
  const output: string[] = [];
  return {
    dependencies: {
      manifestPath: MANIFEST_PATH,
      backupRoot: BACKUP_ROOT,
      listDirectory: async () => directoryEntries([]),
      readFile: async (path: string, encoding?: string) => {
        reads.push(path);
        const value = files.get(path);
        if (value === undefined) throw new Error(`unexpected read ${path}`);
        return encoding ? String(value) : Buffer.isBuffer(value) ? value : Buffer.from(value);
      },
      execFile: async (_file: string, args: readonly string[]) => {
        commands.push([...args]);
        if (chipMac && args.includes("chip_id")) return { stdout: `MAC: ${chipMac}\n`, stderr: "" };
        if (chipMac && args.includes("write_flash")) return { stdout: "Hash of data verified.\n", stderr: "" };
        throw new Error("esptool must not run in this test");
      },
      write: (message: string) => { output.push(message); },
    },
    reads,
    commands,
    output,
  };
}

function executeArguments(confirmSha256 = "b".repeat(64)) {
  return [
    "--execute", "--port", "COM11", "--expected-mac", EXAMPLE_MAC,
    "--confirm-sha256", confirmSha256, "--backup-manifest", BACKUP_MANIFEST_PATH,
  ];
}

test("flash dry-run never invokes esptool or reads a backup manifest", async () => {
  const reviewed = reviewedManifest();
  const { dependencies, commands, reads, output } = flashDependencies(new Map([
    [MANIFEST_PATH, reviewed.manifest],
    [JSON.parse(reviewed.manifest).binaryPath, reviewed.binary],
  ]));
  await runFlashReviewed([], dependencies);
  assert.deepEqual(commands, []);
  assert.deepEqual(reads, [MANIFEST_PATH, JSON.parse(reviewed.manifest).binaryPath]);
  assert.match(output.join(""), new RegExp(`^TEST_SCOPE feature BASE ${"e".repeat(40)}$`, "mu"));
});

test("flash execute without any full Flash backup fails before serial access", async () => {
  const reviewed = reviewedManifest();
  const { dependencies, commands, reads } = flashDependencies(new Map([
    [MANIFEST_PATH, reviewed.manifest],
    [JSON.parse(reviewed.manifest).binaryPath, reviewed.binary],
  ]));
  await assert.rejects(runFlashReviewed(executeArguments(JSON.parse(reviewed.manifest).binarySha256).slice(0, -2), dependencies), /firmware:backup/u);
  assert.deepEqual(reads, [MANIFEST_PATH, JSON.parse(reviewed.manifest).binaryPath]);
  assert.deepEqual(commands, []);
});

test("flash execute rejects a relative --backup-manifest before any file access", async () => {
  const { dependencies, commands, reads } = flashDependencies(new Map());
  await assert.rejects(runFlashReviewed([...executeArguments().slice(0, -1), "flash-backup-manifest.json"], dependencies),
    /absolute/u);
  assert.deepEqual(reads, []);
  assert.deepEqual(commands, []);
});

test("flash execute refuses when --expected-mac differs from the backup target", async () => {
  const reviewed = reviewedManifest();
  const { dependencies, commands } = flashDependencies(new Map([
    [MANIFEST_PATH, reviewed.manifest],
    [JSON.parse(reviewed.manifest).binaryPath, reviewed.binary],
    [BACKUP_MANIFEST_PATH, backupManifest(createHash("sha256").update(FULL_BACKUP).digest("hex"), OTHER_MAC)],
    [BACKUP_PATH, FULL_BACKUP],
  ]), EXAMPLE_MAC);
  await assert.rejects(runFlashReviewed(executeArguments(JSON.parse(reviewed.manifest).binarySha256), dependencies), /full Flash backup target/u);
  assert.deepEqual(commands, []);
});

test("flash execute rejects a short backup binary before accepting its digest or opening serial", async () => {
  const reviewed = reviewedManifest();
  const { dependencies, commands } = flashDependencies(new Map([
    [MANIFEST_PATH, reviewed.manifest],
    [JSON.parse(reviewed.manifest).binaryPath, reviewed.binary],
    [BACKUP_MANIFEST_PATH, backupManifest(createHash("sha256").update(Buffer.alloc(1)).digest("hex"))],
    [BACKUP_PATH, Buffer.alloc(1)],
  ]));
  await assert.rejects(runFlashReviewed(executeArguments(JSON.parse(reviewed.manifest).binarySha256), dependencies), /size/u);
  assert.deepEqual(commands, []);
});

test("flash execute rejects a tampered full-size backup binary before opening serial", async () => {
  const reviewed = reviewedManifest();
  const { dependencies, commands } = flashDependencies(new Map([
    [MANIFEST_PATH, reviewed.manifest],
    [JSON.parse(reviewed.manifest).binaryPath, reviewed.binary],
    [BACKUP_MANIFEST_PATH, backupManifest(createHash("sha256").update(FULL_BACKUP).digest("hex"))],
    [BACKUP_PATH, Buffer.from(FULL_BACKUP).fill(1, 0, 1)],
  ]));
  await assert.rejects(runFlashReviewed(executeArguments(JSON.parse(reviewed.manifest).binarySha256), dependencies), /SHA/u);
  assert.deepEqual(commands, []);
});

function stableArguments(sha256: string, expectedMac = EXAMPLE_MAC) {
  return ["--execute", "--port", "COM11", "--expected-mac", expectedMac, "--confirm-sha256", sha256];
}

test("flash discovers the newest private backup and writes only after three MACs agree", async () => {
  const stable = standardManifest();
  const latestManifest = join(BACKUP_ROOT, "2026-08-31T07-50-00-000Z", "flash-backup-manifest.json");
  const { dependencies, commands } = flashDependencies(new Map([
    [MANIFEST_PATH, stable.manifest],
    [JSON.parse(stable.manifest).binaryPath, stable.binary],
    [latestManifest, backupManifest(createHash("sha256").update(FULL_BACKUP).digest("hex"))],
    [BACKUP_PATH, FULL_BACKUP],
  ]), EXAMPLE_MAC);
  const output: string[] = [];
  await runFlashReviewed(stableArguments(stable.binarySha256), {
    ...dependencies, manifestPath: MANIFEST_PATH,
    listDirectory: async () => directoryEntries(["2026-08-30T07-00-00-000Z", "2026-08-31T07-50-00-000Z"]),
    write: (message) => { output.push(message); },
  });
  assert.equal(commands.length, 2);
  assert.ok(commands[0].includes("chip_id"));
  assert.deepEqual(commands[1].slice(-2), ["0x20000", JSON.parse(stable.manifest).binaryPath]);
  assert.match(output.join(""), /FLASH_HASH_VERIFIED_AND_RESET/u);
});

test("flash refuses a connected chip that is not the backed-up device", async () => {
  const stable = standardManifest();
  const { dependencies, commands } = flashDependencies(new Map([
    [MANIFEST_PATH, stable.manifest],
    [JSON.parse(stable.manifest).binaryPath, stable.binary],
    [BACKUP_MANIFEST_PATH, backupManifest(createHash("sha256").update(FULL_BACKUP).digest("hex"))],
    [BACKUP_PATH, FULL_BACKUP],
  ]), OTHER_MAC);
  await assert.rejects(runFlashReviewed([...stableArguments(stable.binarySha256), "--backup-manifest", BACKUP_MANIFEST_PATH], {
    ...dependencies, manifestPath: MANIFEST_PATH,
  }), /does not match the expected MAC/u);
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes("chip_id"));
});

test("flash accepts an explicit legacy backup location and still rejects a MAC mismatch before serial", async () => {
  const stable = standardManifest();
  const legacyManifest = "C:\\checkout\\firmware\\backups\\2026-08-31T07-50-00-000Z\\flash-backup-manifest.json";
  const { dependencies, commands, reads } = flashDependencies(new Map([
    [MANIFEST_PATH, stable.manifest],
    [JSON.parse(stable.manifest).binaryPath, stable.binary],
    [legacyManifest, backupManifest(createHash("sha256").update(FULL_BACKUP).digest("hex"))],
    [BACKUP_PATH, FULL_BACKUP],
  ]), EXAMPLE_MAC);
  await assert.rejects(runFlashReviewed([...stableArguments(stable.binarySha256, OTHER_MAC), "--backup-manifest", legacyManifest], {
    ...dependencies, manifestPath: MANIFEST_PATH,
  }), /full Flash backup target/u);
  assert.ok(reads.includes(legacyManifest));
  assert.deepEqual(commands, []);
});

test("flash dry-run never reads backups or opens serial", async () => {
  const stable = standardManifest();
  const { dependencies, commands, reads } = flashDependencies(new Map([
    [MANIFEST_PATH, stable.manifest],
    [JSON.parse(stable.manifest).binaryPath, stable.binary],
  ]));
  const output: string[] = [];
  await runFlashReviewed([], { ...dependencies, manifestPath: MANIFEST_PATH, write: (m) => { output.push(m); } });
  assert.deepEqual(commands, []);
  assert.deepEqual(reads, [MANIFEST_PATH, JSON.parse(stable.manifest).binaryPath]);
  assert.match(output.join(""), /SHA256 [0-9a-f]{64}/u);
  await assert.rejects(runFlashReviewed(["--backup-manifest", BACKUP_MANIFEST_PATH], dependencies), /only valid with --execute/u);
});

test("flash refuses version 2 and 3 candidates and points at firmware:review", async () => {
  const legacy = legacyVersion3Manifest();
  const files = new Map<string, string | Buffer>([
    [MANIFEST_PATH, legacy.manifest],
    [JSON.parse(legacy.manifest).binaryPath, legacy.binary],
  ]);
  const dry = flashDependencies(files);
  await runFlashReviewed([], dry.dependencies);
  assert.match(dry.output.join(""), /version 3 predates the standard BLE firmware; run firmware:review again/u);
  assert.deepEqual(dry.commands, []);
  const execute = flashDependencies(files, EXAMPLE_MAC);
  await assert.rejects(runFlashReviewed(executeArguments(legacy.binarySha256), execute.dependencies), /version 3 predates/u);
  assert.deepEqual(execute.commands, []);
  const hil = flashDependencies(new Map([[MANIFEST_PATH, JSON.stringify({ ...JSON.parse(legacy.manifest), version: 2 })]]));
  await assert.rejects(runFlashReviewed(executeArguments(legacy.binarySha256), hil.dependencies), /version 2 predates/u);
});

test("flash rejects the retired --experimental-ble-hil switch before any file or serial access", async () => {
  const { dependencies, commands, reads } = flashDependencies(new Map());
  await assert.rejects(runFlashReviewed(["--experimental-ble-hil", ...executeArguments()], dependencies),
    /firmware:review, then firmware:flash/u);
  await assert.rejects(runFlashReviewed(["--experimental-ble-hil"], dependencies), /standard firmware/u);
  assert.deepEqual(reads, []);
  assert.deepEqual(commands, []);
});

test("backup command fails closed on privacy validation before esptool or manifest output", async () => {
  const commands: string[][] = [];
  const writes: string[] = [];
  const hardened: string[] = [];
  await assert.rejects(runFlashBackup(["--port", "COM11", "--baud", "230400"], {
    now: () => NOW,
    backupRoot: () => BACKUP_ROOT,
    mkdir: async () => undefined,
    writeFile: async (path: string) => { writes.push(path); },
    hardenPrivateFile: async (path: string) => { hardened.push(path); },
    unlink: async () => undefined,
    readPrivateFile: async () => { throw new Error("Sensitive file ACL is not private to the current Windows user"); },
    execFile: async (_file: string, args: string[]) => { commands.push(args); throw new Error("must not execute"); },
    writeManifest: async () => undefined,
    write: () => undefined,
  }), /ACL/u);
  assert.deepEqual(commands, []);
  assert.equal(writes.length, 1);
  assert.equal(dirname(writes[0]), join(BACKUP_ROOT, "2026-08-31T08-00-00-000Z"));
  assert.equal(hardened.length, 1);
});

test("backup command withholds manifest output when the written manifest fails privacy validation", async () => {
  const output: string[] = [];
  const privatePaths: string[] = [];
  const hardened: string[] = [];
  let readFlashTimeout = 0;
  let readFlashArguments: string[] = [];
  let manifests = 0;
  await assert.rejects(runFlashBackup(["--port", "COM11", "--baud", "230400", "--backup-dir", "D:\\private-backups"], {
    now: () => NOW,
    backupRoot: () => { throw new Error("explicit --backup-dir must win over the default root"); },
    mkdir: async () => undefined,
    writeFile: async () => undefined,
    hardenPrivateFile: async (path: string) => { hardened.push(path); },
    unlink: async () => undefined,
    readPrivateFile: async (path: string) => {
      privatePaths.push(path);
      if (privatePaths.length === 1) return Buffer.from("probe");
      if (privatePaths.length === 2 || privatePaths.length === 3) return FULL_BACKUP;
      throw new Error("Sensitive file ACL is not private to the current Windows user");
    },
    execFile: async (_file: string, args: string[], options) => {
      if (args.includes("chip_id")) return { stdout: `MAC: ${EXAMPLE_MAC}\n`, stderr: "" };
      if (args.includes("version")) return { stdout: "esptool 4.12.0\n", stderr: "" };
      if (args.includes("read_flash")) {
        readFlashTimeout = options.timeout;
        readFlashArguments = args;
      }
      return { stdout: "", stderr: "" };
    },
    writeManifest: async () => { manifests += 1; },
    write: (message: string) => { output.push(message); },
    chunkBytes: FULL_BACKUP.byteLength,
  }), /ACL/u);
  assert.equal(manifests, 1);
  assert.equal(privatePaths.length, 4);
  assert.equal(hardened.length, 3);
  assert.equal(hardened[2], join("D:\\private-backups", "2026-08-31T08-00-00-000Z", "watch-full-16mb.bin"));
  assert.equal(readFlashTimeout, 1_800_000);
  assert.deepEqual(readFlashArguments.slice(readFlashArguments.indexOf("--baud"), readFlashArguments.indexOf("read_flash")),
    ["--baud", "230400"]);
  assert.equal(output.some((message) => message.startsWith("BACKUP_MANIFEST ")), false);
});

test("git ignores everything in the legacy in-repository backup directory", () => {
  for (const path of ["firmware/backups/2030-01-01T00-00-00-000Z/flash-backup-manifest.json",
    "firmware/backups/2030-01-01T00-00-00-000Z/watch-full-16mb.bin", "firmware/backups/notes.md"]) {
    const ignored = spawnSync("git", ["check-ignore", "--no-index", "-v", path], { cwd: ROOT, encoding: "utf8" });
    assert.equal(ignored.status, 0, `${path}: ${ignored.stderr}`);
  }
});
