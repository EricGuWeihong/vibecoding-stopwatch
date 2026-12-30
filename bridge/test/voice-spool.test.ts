import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assertPrivateFileAccess } from "../src/runtime/secure-file.ts";
import type { VoicePcmStart } from "../src/voice/pcm-session.ts";
import { VoiceSpoolIdentityConflictError, VoiceSpoolStore } from "../src/voice/voice-spool.ts";
import { InMemoryVoicePcmSink, WifiVoiceSessionRouter } from "../src/voice/wifi-voice-session.ts";

const watchSessionId = "watch-02-00-00-00-00-01";
const context = { watchSessionId, transportLeaseEpoch: 91 };
const voiceSessionId = "123e4567-e89b-42d3-a456-426614174000";
const target = { hostId: "windows-work", provider: "codex" as const,
  sessionId: "thread-1", conversationId: "thread-1", leaseEpoch: 7 };
const start: VoicePcmStart = { type: "voice.start", voiceSessionId, target,
  format: "pcm_s16le", sampleRate: 16_000, channels: 1 };

async function temporarySpool(testContext: { after(callback: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vibecoding-voice-spool-"));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "voice-spool");
}

function router(directory: string, createSink: (start: VoicePcmStart) => InMemoryVoicePcmSink) {
  return new WifiVoiceSessionRouter({
    localHostId: "windows-work", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [], createSink,
    voiceSpoolDirectory: directory,
  });
}

test("voice spool is private and replays durable length-prefixed chunks in order", async (t) => {
  const directory = await temporarySpool(t);
  const store = new VoiceSpoolStore(directory);
  const first = await store.openSession(start);
  const chunks = [Buffer.alloc(1_000, 0x11), Buffer.alloc(2_000, 0x22)];
  await first.appendChunk(0, chunks[0]);
  await first.appendChunk(1, chunks[1]);
  const path = first.path;
  await first.close();

  await assertPrivateFileAccess(path);
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o077, 0);
    assert.equal((await stat(path)).mode & 0o077, 0);
  }
  const recovered = await store.openSession(start);
  const replayed: Uint8Array[] = [];
  await recovered.replay((bytes) => { replayed.push(bytes.slice()); });
  assert.equal(recovered.nextSequence, 2);
  assert.equal(recovered.acceptedBytes, 3_000);
  assert.equal(Buffer.concat(replayed).equals(Buffer.concat(chunks)), true);
  await recovered.close();
});

test("a restarted router restores progress and SHA by replaying into one new ASR sink", async (t) => {
  const directory = await temporarySpool(t);
  const firstSink = new InMemoryVoicePcmSink();
  const first = router(directory, () => firstSink);
  await first.handle("voice.start", start, context);
  const chunks = [Buffer.alloc(4_000, 0x31), Buffer.alloc(4_000, 0x32)];
  await first.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: chunks[0].toString("base64") }, context);
  await first.close();

  const recoveredSink = new InMemoryVoicePcmSink({ rawText: "ok", refinedText: "ok", dictionaryMatches: [] });
  let canonicalStart: VoicePcmStart | undefined;
  const restarted = router(directory, (recoveredStart) => {
    canonicalStart = recoveredStart;
    return recoveredSink;
  });
  const resumed = await restarted.handle("voice.start", { ...start,
    target: { ...target, sessionId: "thread-new", conversationId: "thread-new" } }, context);
  assert.equal(resumed.nextSequence, 1);
  assert.equal(resumed.acceptedBytes, chunks[0].byteLength);
  assert.equal(Buffer.from(recoveredSink.bytes).equals(chunks[0]), true);
  assert.equal(canonicalStart?.target?.sessionId, "thread-1");

  const continued = await restarted.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 1, pcmBase64: chunks[1].toString("base64") }, context);
  assert.equal(continued.nextSequence, 2);
  const audio = Buffer.concat(chunks);
  await restarted.handle("voice.finish", { type: "voice.finish", voiceSessionId,
    totalChunks: 2, totalBytes: audio.byteLength,
    audioSha256: createHash("sha256").update(audio).digest("hex") }, context);
  let status = "processing";
  for (let attempt = 0; attempt < 40 && status === "processing"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    status = (await restarted.handle("voice.status", {
      type: "voice.status", voiceSessionId,
    }, context)).status;
  }
  assert.equal(status, "completed");
  await assert.rejects(access(join(directory, `${voiceSessionId}.spool`)));
  await restarted.close();
});

test("a same-process lost ACK keeps the first target and does not open another ASR sink", async (t) => {
  const directory = await temporarySpool(t);
  let sinkCount = 0;
  const active = router(directory, () => {
    sinkCount += 1;
    return new InMemoryVoicePcmSink();
  });
  await active.handle("voice.start", start, context);
  const chunk = Buffer.alloc(1_000, 0x39);
  const accepted = await active.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: chunk.toString("base64") }, context);
  assert.equal(accepted.nextSequence, 1);

  const resumed = await active.handle("voice.start", { ...start,
    target: { ...target, conversationId: "thread-other" } }, context);
  assert.equal(resumed.nextSequence, 1);
  assert.equal(resumed.acceptedBytes, chunk.byteLength);
  assert.equal(sinkCount, 1);

  await assert.rejects(active.handle("voice.start", { ...start, format: "opus",
    frameDurationMs: 20, preSkip: 312 }, context), /identity conflicts/u);
  assert.equal(sinkCount, 1);
  await active.close();
});

test("retained audio preserves its first target while rejecting a different audio format", async (t) => {
  const directory = await temporarySpool(t);
  const store = new VoiceSpoolStore(directory);
  const session = await store.openSession(start);
  await session.appendChunk(0, Buffer.alloc(1_000, 0x41));
  await session.close();

  const resumed = await store.openSession({ ...start,
    target: { ...target, sessionId: "thread-2", conversationId: "thread-2" } });
  assert.equal(resumed.start.target?.sessionId, "thread-1");
  await resumed.close();
  await assert.rejects(store.openSession({ ...start, format: "opus",
    frameDurationMs: 20, preSkip: 312 }), VoiceSpoolIdentityConflictError);
});

test("user cancellation removes the spool while disconnect keeps it recoverable", async (t) => {
  const directory = await temporarySpool(t);
  const cancelledId = "223e4567-e89b-42d3-a456-426614174000";
  const cancelledStart = { ...start, voiceSessionId: cancelledId };
  const cancelled = router(directory, () => new InMemoryVoicePcmSink());
  await cancelled.handle("voice.start", cancelledStart, context);
  await cancelled.handle("voice.cancel", { type: "voice.cancel", voiceSessionId: cancelledId,
    reason: "user" }, context);
  await assert.rejects(access(join(directory, `${cancelledId}.spool`)));
  await cancelled.close();

  const disconnectedId = "323e4567-e89b-42d3-a456-426614174000";
  const disconnectedStart = { ...start, voiceSessionId: disconnectedId };
  const disconnected = router(directory, () => new InMemoryVoicePcmSink());
  await disconnected.handle("voice.start", disconnectedStart, context);
  await disconnected.handle("voice.chunk", { type: "voice.chunk", voiceSessionId: disconnectedId,
    sequence: 0, pcmBase64: Buffer.alloc(1_000, 0x51).toString("base64") }, context);
  await disconnected.handle("voice.cancel", { type: "voice.cancel", voiceSessionId: disconnectedId,
    reason: "disconnect" }, context);
  await access(join(directory, `${disconnectedId}.spool`));
  await disconnected.close();
});
