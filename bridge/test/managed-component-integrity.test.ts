import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { verifyManagedComponent } from "../src/firmware/managed-component-integrity.ts";

test("managed component integrity accepts exact bytes and rejects local source edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-managed-component-"));
  await mkdir(join(root, "include"));
  const source = Buffer.from("locked upstream source\n");
  await writeFile(join(root, "include/source.h"), source);
  const checksum = join(root, "CHECKSUMS.json");
  await writeFile(checksum, JSON.stringify({ version: "1.0", algorithm: "sha256", files: [{
    path: "include/source.h", size: source.byteLength,
    hash: createHash("sha256").update(source).digest("hex"),
  }] }));
  assert.equal(await verifyManagedComponent(checksum), 1);
  await writeFile(join(root, "include/source.h"), "locally modified source\n");
  await assert.rejects(verifyManagedComponent(checksum), /integrity mismatch: include\/source.h/u);
});

test("managed component integrity rejects traversal and malformed manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-managed-component-invalid-"));
  const checksum = join(root, "CHECKSUMS.json");
  await writeFile(checksum, JSON.stringify({ version: "1.0", algorithm: "sha256", files: [{
    path: "../outside", size: 1, hash: "0".repeat(64),
  }] }));
  await assert.rejects(verifyManagedComponent(checksum), /checksum entry/u);
});

test("managed component integrity accepts only a hash-attested local patch", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-managed-patch-"));
  const component = join(root, "vendor");
  const patches = join(root, "patches");
  await mkdir(component);
  await mkdir(patches);
  const upstream = Buffer.from("upstream\n");
  const patched = Buffer.from("patched\n");
  const sourcePath = join(component, "source.cc");
  await writeFile(sourcePath, patched);
  const checksumBytes = Buffer.from(JSON.stringify({ version: "1.0", algorithm: "sha256", files: [{
    path: "source.cc", size: upstream.byteLength,
    hash: createHash("sha256").update(upstream).digest("hex"),
  }] }));
  const checksum = join(component, "CHECKSUMS.json");
  await writeFile(checksum, checksumBytes);
  const patchBytes = Buffer.from("auditable patch\n");
  await writeFile(join(patches, "change.patch"), patchBytes);
  const override = join(patches, "vendor.override.json");
  await writeFile(override, JSON.stringify({
    version: "1.0", algorithm: "sha256", component: "vendor",
    upstream_manifest_hash: createHash("sha256").update(checksumBytes).digest("hex"),
    patch: "change.patch", patch_hash: createHash("sha256").update(patchBytes).digest("hex"),
    files: [{
      path: "source.cc", upstream_size: upstream.byteLength,
      upstream_hash: createHash("sha256").update(upstream).digest("hex"),
      patched_size: patched.byteLength,
      patched_hash: createHash("sha256").update(patched).digest("hex"),
    }],
  }));
  assert.equal(await verifyManagedComponent(checksum, override), 1);
  await writeFile(sourcePath, "other bytes\n");
  await assert.rejects(verifyManagedComponent(checksum, override), /integrity mismatch/u);
  await writeFile(sourcePath, patched);
  await writeFile(join(patches, "change.patch"), "tampered patch\n");
  await assert.rejects(verifyManagedComponent(checksum, override), /patch integrity mismatch/u);
});

test("managed component integrity rejects files outside the checksum manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-managed-component-extra-"));
  await mkdir(join(root, "src"));
  const source = Buffer.from("locked upstream source\n");
  await writeFile(join(root, "src/source.c"), source);
  const checksum = join(root, "CHECKSUMS.json");
  await writeFile(checksum, JSON.stringify({ version: "1.0", algorithm: "sha256", files: [{
    path: "src/source.c", size: source.byteLength,
    hash: createHash("sha256").update(source).digest("hex"),
  }] }));
  // The component manager's own hash file is expected next to the sources.
  await writeFile(join(root, ".component_hash"), "0".repeat(64));
  assert.equal(await verifyManagedComponent(checksum), 1);
  await writeFile(join(root, "src/injected.c"), "int injected;\n");
  await assert.rejects(verifyManagedComponent(checksum), /outside its checksum manifest: src\/injected\.c/u);
  await rm(join(root, "src/injected.c"));
  // Only the top-level manager files are allowed, not look-alikes deeper in the tree.
  await writeFile(join(root, "src/.component_hash"), "0".repeat(64));
  await assert.rejects(verifyManagedComponent(checksum), /outside its checksum manifest: src\/\.component_hash/u);
});