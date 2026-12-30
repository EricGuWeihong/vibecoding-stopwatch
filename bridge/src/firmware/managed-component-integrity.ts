import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

interface ComponentChecksumEntry {
  readonly path: string;
  readonly size: number;
  readonly hash: string;
}

interface ComponentOverrideEntry {
  readonly path: string;
  readonly upstreamSize: number;
  readonly upstreamHash: string;
  readonly patchedSize: number;
  readonly patchedHash: string;
}

interface ComponentOverride {
  readonly component: string;
  readonly upstreamManifestHash: string;
  readonly patch: string;
  readonly patchHash: string;
  readonly files: ReadonlyMap<string, ComponentOverrideEntry>;
}

function validHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function validRelativePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.startsWith("/") &&
    !value.split("/").includes("..");
}

function parseOverride(value: unknown): ComponentOverride {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid managed component override");
  }
  const root = value as Record<string, unknown>;
  if (root.version !== "1.0" || root.algorithm !== "sha256" ||
      typeof root.component !== "string" || !/^[A-Za-z0-9_.-]+$/u.test(root.component) ||
      !validHash(root.upstream_manifest_hash) || !validRelativePath(root.patch) ||
      !validHash(root.patch_hash) || !Array.isArray(root.files) || root.files.length === 0) {
    throw new Error("Invalid managed component override");
  }
  const files = new Map<string, ComponentOverrideEntry>();
  for (const candidate of root.files) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("Invalid managed component override entry");
    }
    const entry = candidate as Record<string, unknown>;
    if (!validRelativePath(entry.path) || files.has(entry.path) ||
        !Number.isSafeInteger(entry.upstream_size) || (entry.upstream_size as number) < 0 ||
        !validHash(entry.upstream_hash) ||
        !Number.isSafeInteger(entry.patched_size) || (entry.patched_size as number) < 0 ||
        !validHash(entry.patched_hash)) {
      throw new Error("Invalid managed component override entry");
    }
    files.set(entry.path, {
      path: entry.path,
      upstreamSize: entry.upstream_size as number,
      upstreamHash: entry.upstream_hash,
      patchedSize: entry.patched_size as number,
      patchedHash: entry.patched_hash,
    });
  }
  return {
    component: root.component,
    upstreamManifestHash: root.upstream_manifest_hash,
    patch: root.patch,
    patchHash: root.patch_hash,
    files,
  };
}

function parseChecksumManifest(value: unknown): readonly ComponentChecksumEntry[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid managed component checksum manifest");
  }
  const manifest = value as Record<string, unknown>;
  if (manifest.version !== "1.0" || manifest.algorithm !== "sha256" || !Array.isArray(manifest.files)) {
    throw new Error("Invalid managed component checksum manifest");
  }
  const paths = new Set<string>();
  return manifest.files.map((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("Invalid managed component checksum entry");
    }
    const entry = candidate as Record<string, unknown>;
    if (Object.keys(entry).sort().join(",") !== "hash,path,size" || typeof entry.path !== "string" ||
        entry.path.length === 0 || entry.path.startsWith("/") || entry.path.split("/").includes("..") ||
        !Number.isSafeInteger(entry.size) || (entry.size as number) < 0 ||
        typeof entry.hash !== "string" || !/^[0-9a-f]{64}$/u.test(entry.hash) || paths.has(entry.path)) {
      throw new Error("Invalid managed component checksum entry");
    }
    paths.add(entry.path);
    return { path: entry.path, size: entry.size as number, hash: entry.hash };
  });
}

// Files the ESP-IDF component manager adds next to the upstream sources. They
// are not listed in CHECKSUMS.json, but nothing else may be: an unlisted file
// can still be picked up by a component's CMake globbing or include paths.
const COMPONENT_MANAGER_FILES = new Set([".component_hash", "CHECKSUMS.json"]);

async function listComponentFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string, prefix: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(join(directory, entry.name), relative);
      else if (entry.isFile()) files.push(relative);
      else throw new Error(`Managed component contains a non-regular file: ${relative}`);
    }
  }
  await visit(root, "");
  return files;
}

export async function verifyManagedComponent(checksumPath: string, overridePath?: string): Promise<number> {
  const bytes = await readFile(checksumPath);
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Invalid managed component checksum JSON"); }
  const entries = parseChecksumManifest(parsed);
  const root = dirname(checksumPath);
  let override: ComponentOverride | undefined;
  if (overridePath) {
    let overrideJson: unknown;
    try { overrideJson = JSON.parse(await readFile(overridePath, "utf8")); }
    catch { throw new Error("Invalid managed component override JSON"); }
    override = parseOverride(overrideJson);
    if (override.component !== basename(root) ||
        createHash("sha256").update(bytes).digest("hex") !== override.upstreamManifestHash) {
      throw new Error("Managed component override does not match upstream manifest");
    }
    const patchBytes = await readFile(join(dirname(overridePath), override.patch));
    if (createHash("sha256").update(patchBytes).digest("hex") !== override.patchHash) {
      throw new Error("Managed component patch integrity mismatch");
    }
  }
  for (const entry of entries) {
    const patched = override?.files.get(entry.path);
    if (patched && (patched.upstreamSize !== entry.size || patched.upstreamHash !== entry.hash)) {
      throw new Error(`Managed component override upstream mismatch: ${entry.path}`);
    }
    const path = join(root, entry.path);
    const metadata = await stat(path);
    const expectedSize = patched?.patchedSize ?? entry.size;
    const expectedHash = patched?.patchedHash ?? entry.hash;
    if (!metadata.isFile() || metadata.size !== expectedSize) {
      throw new Error(`Managed component integrity mismatch: ${entry.path}`);
    }
    const hash = createHash("sha256").update(await readFile(path)).digest("hex");
    if (hash !== expectedHash) throw new Error(`Managed component integrity mismatch: ${entry.path}`);
  }
  const manifestPaths = new Set(entries.map((entry) => entry.path));
  if (override) {
    for (const path of override.files.keys()) {
      if (!manifestPaths.has(path)) throw new Error(`Managed component override path is not upstream: ${path}`);
    }
  }
  const unexpected = (await listComponentFiles(root))
    .filter((path) => !manifestPaths.has(path) && !COMPONENT_MANAGER_FILES.has(path)).sort();
  if (unexpected.length > 0) {
    throw new Error(`Managed component contains files outside its checksum manifest: ${unexpected.slice(0, 10).join(", ")}`);
  }
  return entries.length;
}
