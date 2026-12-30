import { open } from "node:fs/promises";

export type CodexRolloutLifecycle = "running" | "terminal" | "unknown";

const CHUNK_BYTES = 64 * 1024;
const MAX_INITIAL_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_INACTIVE_MS = 30 * 60 * 1_000;

interface RolloutCacheEntry {
  readonly inode: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly lifecycle: CodexRolloutLifecycle;
}

const rolloutCache = new Map<string, RolloutCacheEntry>();

function lifecycleFromLine(line: string): CodexRolloutLifecycle {
  if (!line.includes('"type":"event_msg"')) return "unknown";
  try {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record.type !== "event_msg" || typeof record.payload !== "object" || record.payload === null) {
      return "unknown";
    }
    const eventType = (record.payload as Record<string, unknown>).type;
    if (eventType === "task_started") return "running";
    if (eventType === "task_complete" || eventType === "turn_aborted" || eventType === "thread_rolled_back") {
      return "terminal";
    }
  } catch {
    // The newest line may still be in flight. Earlier complete JSONL records remain usable.
  }
  return "unknown";
}

export function findLatestCodexLifecycleEvent(jsonLines: string): CodexRolloutLifecycle {
  const lines = jsonLines.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const lifecycle = lifecycleFromLine(lines[index] ?? "");
    if (lifecycle !== "unknown") return lifecycle;
  }
  return "unknown";
}

export async function readCodexRolloutLifecycle(
  path: string,
  nowMs = Date.now(),
): Promise<CodexRolloutLifecycle> {
  if (!path.trim()) return "unknown";
  let handle;
  try {
    handle = await open(path, "r");
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size <= 0 ||
        nowMs - metadata.mtimeMs > MAX_INACTIVE_MS || metadata.mtimeMs - nowMs > 60_000) {
      return "unknown";
    }

    const cached = rolloutCache.get(path);
    if (cached && cached.inode === metadata.ino && cached.size === metadata.size &&
        cached.mtimeMs === metadata.mtimeMs) {
      return cached.lifecycle;
    }
    if (cached && cached.inode === metadata.ino && metadata.size > cached.size &&
        metadata.size - cached.size <= MAX_INITIAL_SCAN_BYTES) {
      const length = metadata.size - cached.size;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, cached.size);
      const appendedLifecycle = findLatestCodexLifecycleEvent(buffer.subarray(0, bytesRead).toString("utf8"));
      const lifecycle = appendedLifecycle === "unknown" ? cached.lifecycle : appendedLifecycle;
      if (bytesRead > 0 && buffer[bytesRead - 1] === 0x0a) {
        rolloutCache.set(path, {
          inode: metadata.ino,
          size: metadata.size,
          mtimeMs: metadata.mtimeMs,
          lifecycle,
        });
      }
      return lifecycle;
    }

    let position = metadata.size;
    let scanned = 0;
    let suffix = "";
    while (position > 0 && scanned < MAX_INITIAL_SCAN_BYTES) {
      const length = Math.min(CHUNK_BYTES, position, MAX_INITIAL_SCAN_BYTES - scanned);
      const start = position - length;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (bytesRead <= 0) break;
      const combined = buffer.subarray(0, bytesRead).toString("utf8") + suffix;
      const lines = combined.split("\n");
      suffix = start > 0 ? (lines.shift() ?? "") : "";
      const lifecycle = findLatestCodexLifecycleEvent(lines.join("\n"));
      if (lifecycle !== "unknown") {
        const endsWithNewline = position === metadata.size && bytesRead > 0 && buffer[bytesRead - 1] === 0x0a;
        if (!endsWithNewline) return lifecycle;
        rolloutCache.set(path, {
          inode: metadata.ino,
          size: metadata.size,
          mtimeMs: metadata.mtimeMs,
          lifecycle,
        });
        return lifecycle;
      }
      position = start;
      scanned += bytesRead;
    }
    const lifecycle = position === 0 ? lifecycleFromLine(suffix) : "unknown";
    if (metadata.size > 0) {
      const finalByte = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(finalByte, 0, 1, metadata.size - 1);
      if (bytesRead === 1 && finalByte[0] === 0x0a) {
        rolloutCache.set(path, {
          inode: metadata.ino,
          size: metadata.size,
          mtimeMs: metadata.mtimeMs,
          lifecycle,
        });
      }
    }
    return lifecycle;
  } catch {
    rolloutCache.delete(path);
    return "unknown";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
