import { parseWatchDataSnapshot, type WatchDataSnapshot } from "../../../shared/watch-ui/snapshot.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeWatchDataSnapshot(snapshot: WatchDataSnapshot): Uint8Array {
  return encoder.encode(JSON.stringify(snapshot));
}

export function decodeWatchDataSnapshot(payload: Uint8Array): WatchDataSnapshot {
  return parseWatchDataSnapshot(JSON.parse(decoder.decode(payload)));
}
