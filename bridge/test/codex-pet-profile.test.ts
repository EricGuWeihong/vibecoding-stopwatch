import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { discoverSelectedCodexPet } from "../src/config/codex-pet-profile.ts";

test("selected custom Codex pet resolves through the v2 manifest", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibecoding-pet-"));
  const petDirectory = path.join(root, "pets", "redpanda");
  await mkdir(petDirectory, { recursive: true });
  await writeFile(path.join(root, "config.toml"), 'selected-avatar-id = "custom:redpanda"\n');
  await writeFile(path.join(petDirectory, "pet.json"), JSON.stringify({
    id: "redpanda",
    displayName: "Red Panda",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  }));
  await writeFile(path.join(petDirectory, "spritesheet.webp"), "test");

  const discovered = await discoverSelectedCodexPet(root);
  assert.equal(discovered?.displayName, "Red Panda");
  assert.equal(discovered?.profile.assetId, "codex.pet.custom.redpanda");
  assert.deepEqual(discovered?.profile.spriteSheet, {
    version: 2, columns: 8, rows: 11, cellWidth: 192, cellHeight: 208,
  });
});

test("custom Codex pet discovery rejects path traversal", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibecoding-pet-"));
  const petDirectory = path.join(root, "pets", "bad");
  await mkdir(petDirectory, { recursive: true });
  await writeFile(path.join(root, "config.toml"), 'selected-avatar-id = "custom:bad"\n');
  await writeFile(path.join(petDirectory, "pet.json"), JSON.stringify({
    id: "bad", displayName: "Bad", spriteVersionNumber: 2, spritesheetPath: "../secret.webp",
  }));
  assert.equal(await discoverSelectedCodexPet(root), null);
});
