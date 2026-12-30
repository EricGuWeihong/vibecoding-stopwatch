import { homedir } from "node:os";
import path from "node:path";
import { readFile, realpath } from "node:fs/promises";

import type { WatchPetProfile } from "../../../shared/watch-ui/model.ts";

export interface DiscoveredCodexPet {
  readonly profile: WatchPetProfile;
  readonly displayName: string;
  readonly spritePath: string;
}

interface CodexPetManifest {
  readonly id?: unknown;
  readonly displayName?: unknown;
  readonly spriteVersionNumber?: unknown;
  readonly spritesheetPath?: unknown;
}

function codexRoot(): string {
  return process.env.CODEX_HOME || path.join(homedir(), ".codex");
}

export async function discoverSelectedCodexPet(root = codexRoot()): Promise<DiscoveredCodexPet | null> {
  let config: string;
  try {
    config = await readFile(path.join(root, "config.toml"), "utf8");
  } catch {
    return null;
  }
  const selected = config.match(/^selected-avatar-id\s*=\s*"custom:([A-Za-z0-9._-]+)"\s*$/m)?.[1];
  if (!selected) return null;

  const petDirectory = path.join(root, "pets", selected);
  let manifest: CodexPetManifest;
  try {
    manifest = JSON.parse(await readFile(path.join(petDirectory, "pet.json"), "utf8")) as CodexPetManifest;
  } catch {
    return null;
  }
  if (manifest.id !== selected || typeof manifest.displayName !== "string" ||
      manifest.spriteVersionNumber !== 2 || typeof manifest.spritesheetPath !== "string" ||
      !/^[A-Za-z0-9._-]+$/.test(manifest.spritesheetPath)) return null;

  try {
    const [directoryRealPath, spriteRealPath] = await Promise.all([
      realpath(petDirectory),
      realpath(path.join(petDirectory, manifest.spritesheetPath)),
    ]);
    if (path.dirname(spriteRealPath) !== directoryRealPath) return null;
    return {
      profile: {
        assetId: `codex.pet.custom.${selected}`,
        interactionPhrases: ["READY TO CODE!", "HELLO!", "LET'S BUILD!"],
        spriteSheet: { version: 2, columns: 8, rows: 11, cellWidth: 192, cellHeight: 208 },
      },
      displayName: manifest.displayName,
      spritePath: spriteRealPath,
    };
  } catch {
    return null;
  }
}
