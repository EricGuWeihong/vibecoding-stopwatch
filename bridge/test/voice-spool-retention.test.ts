import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  VOICE_MAX_RECORDING_SECONDS,
  VOICE_OPUS_MAX_BYTES,
  VOICE_PCM_MAX_BYTES,
  VOICE_PCM_MAX_CHUNK_BYTES,
  VoicePcmSessionReceiver,
  type VoicePcmSink,
  type VoicePcmStart,
} from "../src/voice/pcm-session.ts";
import {
  VOICE_SPOOL_DEFAULT_MAX_AGE_MS,
  VoiceSpoolStore,
  voiceSpoolMaxAgeMs,
} from "../src/voice/voice-spool.ts";

const id = (index: number): string => `123e4567-e89b-42d3-a456-4266141740${String(index).padStart(2, "0")}`;
const opusStart = (index: number): VoicePcmStart => ({ type: "voice.start", voiceSessionId: id(index),
  format: "opus", sampleRate: 16_000, channels: 1, frameDurationMs: 20, preSkip: 312 });
const sink = (): VoicePcmSink => ({ start: () => undefined, write: () => undefined,
  finish: () => undefined, abort: () => undefined });

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-spool-retention-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

async function age(path: string, minutes: number): Promise<void> {
  const then = new Date(Date.now() - minutes * 60_000);
  await utimes(path, then, then);
}

test("one recording is limited to ten minutes of audio, not to the 4 GiB wire bound", () => {
  assert.equal(VOICE_MAX_RECORDING_SECONDS, 600);
  assert.equal(VOICE_PCM_MAX_BYTES, 600 * 16_000 * 2);
  assert.equal(VOICE_OPUS_MAX_BYTES, 4 * 1024 * 1024);
  assert.ok(VOICE_PCM_MAX_BYTES < 0xffff_ffff / 200);
});

test("the retention age comes from the environment and never becomes 'for ever'", () => {
  assert.equal(VOICE_SPOOL_DEFAULT_MAX_AGE_MS, 30 * 60_000);
  assert.equal(voiceSpoolMaxAgeMs({}), 30 * 60_000);
  assert.equal(voiceSpoolMaxAgeMs({ VIBECODING_VOICE_SPOOL_MAX_AGE_MINUTES: "5" }), 5 * 60_000);
  for (const value of ["0", "-3", "forever", "", "1e9"]) {
    assert.equal(voiceSpoolMaxAgeMs({ VIBECODING_VOICE_SPOOL_MAX_AGE_MINUTES: value }), 30 * 60_000, value);
  }
});

test("a sweep deletes retained recordings past the age limit and keeps recent and open ones", async () => {
  await withDirectory(async (directory) => {
    const store = new VoiceSpoolStore(directory, { maxAgeMs: 30 * 60_000 });
    // A recording interrupted long ago, one interrupted just now, and one in progress.
    const stale = await store.openSession(opusStart(1));
    await stale.appendChunk(0, Buffer.alloc(512, 1));
    await stale.close();
    const recent = await store.openSession(opusStart(2));
    await recent.appendChunk(0, Buffer.alloc(512, 2));
    await recent.close();
    const active = await store.openSession(opusStart(3));
    await active.appendChunk(0, Buffer.alloc(512, 3));
    await age(stale.path, 31);
    await age(active.path, 120);
    // Files that are not spools are never touched.
    await writeFile(join(directory, "notes.txt"), "keep");
    await age(join(directory, "notes.txt"), 500);

    const result = await store.sweep();
    assert.deepEqual({ expired: result.removedExpired, space: result.removedForSpace, retained: result.retained },
      { expired: 1, space: 0, retained: 2 });
    await assert.rejects(access(stale.path));
    await access(recent.path);
    await access(active.path);
    await access(join(directory, "notes.txt"));

    // Once the recording in progress is closed it ages out like any other.
    await active.close();
    await age(active.path, 120);
    assert.equal((await store.sweep()).removedExpired, 1);
    await assert.rejects(access(active.path));
  });
});

test("a sweep keeps the spool directory within its total size, oldest first", async () => {
  await withDirectory(async (directory) => {
    const store = new VoiceSpoolStore(directory, { maxAgeMs: 24 * 60 * 60_000, maxTotalBytes: 20 * 1024 });
    const paths: string[] = [];
    for (let index = 1; index <= 4; index += 1) {
      const session = await store.openSession(opusStart(index));
      await session.appendChunk(0, Buffer.alloc(VOICE_PCM_MAX_CHUNK_BYTES, index));
      await session.close();
      await age(session.path, 10 - index);
      paths.push(session.path);
    }
    const result = await store.sweep();
    assert.equal(result.removedForSpace, 2);
    assert.ok(result.retainedBytes <= 20 * 1024);
    await assert.rejects(access(paths[0]!));
    await assert.rejects(access(paths[1]!));
    await access(paths[2]!);
    await access(paths[3]!);
  });
});

test("a sweep of a directory that does not exist yet is not an error", async () => {
  const store = new VoiceSpoolStore(join(tmpdir(), "vibecoding-spool-never-created"));
  assert.deepEqual(await store.sweep(), { removedExpired: 0, removedForSpace: 0, retained: 0, retainedBytes: 0 });
});

test("a recording that exceeds the limit is refused and its retained audio is deleted", async () => {
  await withDirectory(async (directory) => {
    const store = new VoiceSpoolStore(directory);
    const spool = await store.openSession(opusStart(1));
    const receiver = new VoicePcmSessionReceiver(sink(), () => 1_000, undefined, undefined, spool);
    await receiver.start(opusStart(1));
    const chunk = Buffer.alloc(VOICE_PCM_MAX_CHUNK_BYTES, 9);
    const allowed = Math.floor(VOICE_OPUS_MAX_BYTES / chunk.byteLength);
    for (let sequence = 0; sequence < allowed; sequence += 1) {
      await receiver.chunk({ type: "voice.chunk", voiceSessionId: id(1), sequence, bytes: chunk });
    }
    assert.equal(receiver.acceptedBytes, VOICE_OPUS_MAX_BYTES);
    await assert.rejects(receiver.chunk({ type: "voice.chunk", voiceSessionId: id(1), sequence: allowed, bytes: chunk }),
      /duration violation/u);
    assert.deepEqual(await readdir(directory), []);
  });
});

test("audio that fails its integrity check is deleted rather than retained", async () => {
  await withDirectory(async (directory) => {
    const store = new VoiceSpoolStore(directory);
    const spool = await store.openSession(opusStart(1));
    const receiver = new VoicePcmSessionReceiver(sink(), () => 1_000, undefined, undefined, spool);
    await receiver.start(opusStart(1));
    const audio = Buffer.alloc(1_024, 5);
    await receiver.chunk({ type: "voice.chunk", voiceSessionId: id(1), sequence: 0, bytes: audio });
    await assert.rejects(receiver.finish({ type: "voice.finish", voiceSessionId: id(1), totalChunks: 1,
      totalBytes: audio.byteLength, audioSha256: createHash("sha256").update("other").digest("hex") }),
      /hash mismatch/u);
    assert.deepEqual(await readdir(directory), []);
  });
});

test("a recoverable failure keeps its audio for a resume, and the sweep removes it once it is old", async () => {
  await withDirectory(async (directory) => {
    const store = new VoiceSpoolStore(directory);
    const spool = await store.openSession(opusStart(1));
    const receiver = new VoicePcmSessionReceiver(sink(), () => 1_000, undefined, undefined, spool);
    await receiver.start(opusStart(1));
    await receiver.chunk({ type: "voice.chunk", voiceSessionId: id(1), sequence: 0, bytes: Buffer.alloc(1_024, 5) });
    await receiver.cancel({ type: "voice.cancel", voiceSessionId: id(1), reason: "disconnect" });
    assert.equal((await readdir(directory)).length, 1);
    assert.equal((await store.sweep()).removedExpired, 0);
    await age(spool.path, 45);
    assert.equal((await store.sweep()).removedExpired, 1);
    assert.deepEqual(await readdir(directory), []);
  });
});
