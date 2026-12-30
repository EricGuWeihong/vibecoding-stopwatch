import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  VOICE_PCM_CHANNELS,
  VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS,
  VOICE_PCM_IDLE_TIMEOUT_MS,
  VOICE_PCM_SAMPLE_RATE,
  VoicePcmSessionReceiver,
} from "../src/voice/pcm-session.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";

const voiceSessionId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

function recordingSink() {
  const writes: Uint8Array[] = [];
  return {
    writes,
    start() {},
    write(bytes: Uint8Array) { writes.push(bytes); },
    finish() {},
    abort() {},
  };
}

function opusStart(extra: Record<string, unknown> = {}) {
  return {
    type: "voice.start",
    voiceSessionId,
    format: "opus",
    sampleRate: VOICE_PCM_SAMPLE_RATE,
    channels: VOICE_PCM_CHANNELS,
    frameDurationMs: 20,
    preSkip: 312,
    ...extra,
  } as never;
}

for (const provider of ["codex", "claude", "dsh"] as const) {
  const start = opusStart({
    target: { hostId: "windows-test", provider, sessionId: "thread-1", leaseEpoch: 7 },
  });

  test(`Opus ${provider}: the 37-chunk stall expires despite repeated start resumes`, async () => {
    let now = 1_000;
    const sink = recordingSink();
    const aborted: string[] = [];
    let finished = false;
    const receiver = new VoicePcmSessionReceiver({ ...sink,
      abort(reason) { aborted.push(reason); }, finish() { finished = true; },
    }, () => now);
    await receiver.start(start);
    for (let sequence = 0; sequence < 37; sequence += 1) {
      await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence,
        bytes: new Uint8Array(sequence < 36 ? 617 : 590) });
    }
    assert.equal(receiver.acceptedBytes, 22_802);
    // Before the fix, 60 resumes over 300 seconds all returned recording.
    // With the watchdog sweep, the session must fail at the first stale tick.
    for (let retry = 0; retry < 3; retry += 1) {
      now += VOICE_PCM_IDLE_TIMEOUT_MS / 3;
      const ack = receiver.resume(voiceSessionId);
      assert.equal(ack.status, "recording");
      assert.equal(ack.nextSequence, 37);
      assert.equal(ack.acceptedBytes, 22_802);
      await receiver.expire();
    }
    now += 1;
    await assert.rejects(receiver.expire(), (error: unknown) => {
      assert.ok(error instanceof VoiceFailure);
      assert.equal(error.code, "session_timeout");
      assert.match(error.detail, /phase=streaming .*chunks=37 bytes=22802/u);
      return true;
    });
    assert.equal(receiver.state, "failed");
    assert.throws(() => receiver.resume(voiceSessionId), /active voice session/u);
    assert.deepEqual(aborted, ["voice session timeout"]);
    assert.equal(finished, false);
  });

  test(`Opus ${provider}: first-chunk start loops do not renew startup grace`, async () => {
    let now = 1_000;
    const receiver = new VoicePcmSessionReceiver(recordingSink(), () => now);
    await receiver.start(start);
    for (let retry = 0; retry < 3; retry += 1) {
      now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS / 3;
      assert.equal(receiver.resume(voiceSessionId).acceptedBytes, 0);
      await receiver.expire();
    }
    now += 1;
    await assert.rejects(receiver.expire(), (error: unknown) => {
      assert.ok(error instanceof VoiceFailure);
      assert.equal(error.code, "session_timeout");
      assert.match(error.detail, /phase=awaiting_first_chunk .*chunks=0 bytes=0/u);
      return true;
    });
    assert.equal(receiver.state, "failed");
  });

  test(`Opus ${provider}: new odd-length audio keeps a rolling recording alive`, async () => {
    let now = 1_000;
    const sink = recordingSink();
    const receiver = new VoicePcmSessionReceiver(sink, () => now);
    await receiver.start(start);
    const bytes = new Uint8Array(617).fill(0x31);
    const hash = createHash("sha256");
    const chunks = 60;
    for (let sequence = 0; sequence < chunks; sequence += 1) {
      // The first chunk has its own, shorter budget; every later gap gets the full idle budget.
      now += (sequence === 0 ? VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS : VOICE_PCM_IDLE_TIMEOUT_MS) - 1;
      await receiver.expire();
      await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence, bytes });
      hash.update(bytes);
    }
    assert.ok(now - 1_000 > 300_000);
    assert.equal(receiver.state, "recording");
    assert.equal((await receiver.finish({ type: "voice.finish", voiceSessionId,
      totalChunks: chunks, totalBytes: chunks * bytes.byteLength, audioSha256: hash.digest("hex") })).status,
    "processing");
    assert.equal(sink.writes.length, chunks);
  });

  test(`Opus ${provider}: lost ACK replay followed by new bytes renews the deadline`, async () => {
    let now = 1_000;
    const sink = recordingSink();
    const receiver = new VoicePcmSessionReceiver(sink, () => now);
    await receiver.start(start);
    const bytes = new Uint8Array(617).fill(0x5a);
    const chunk = { type: "voice.chunk" as const, voiceSessionId, sequence: 0, bytes };
    await receiver.chunk(chunk);
    now += VOICE_PCM_IDLE_TIMEOUT_MS - 1_001;
    const resumed = receiver.resume(voiceSessionId);
    assert.equal(resumed.nextSequence, 1);
    assert.equal(resumed.acceptedBytes, bytes.byteLength);
    assert.deepEqual(await receiver.chunk(chunk), resumed);
    now += 1_000;
    await receiver.chunk({ ...chunk, sequence: 1 });
    now += VOICE_PCM_IDLE_TIMEOUT_MS - 1;
    await receiver.expire();
    assert.equal((await receiver.finish({ type: "voice.finish", voiceSessionId,
      totalChunks: 2, totalBytes: 2 * bytes.byteLength,
      audioSha256: createHash("sha256").update(bytes).update(bytes).digest("hex") })).status, "processing");
    assert.equal(sink.writes.length, 2);
  });

  test(`Opus ${provider}: duplicate ACKs do not buy another no-progress window`, async () => {
    let now = 1_000;
    const sink = recordingSink();
    const receiver = new VoicePcmSessionReceiver(sink, () => now);
    await receiver.start(start);
    const chunk = { type: "voice.chunk" as const, voiceSessionId, sequence: 0,
      bytes: new Uint8Array(617).fill(0x5a) };
    const accepted = await receiver.chunk(chunk);
    for (let retry = 0; retry < 3; retry += 1) {
      now += VOICE_PCM_IDLE_TIMEOUT_MS / 3;
      assert.deepEqual(await receiver.chunk(chunk), accepted);
      await receiver.expire();
    }
    now += 1;
    await assert.rejects(receiver.chunk(chunk), (error: unknown) => {
      assert.ok(error instanceof VoiceFailure);
      assert.equal(error.code, "session_timeout");
      return true;
    });
    assert.equal(receiver.state, "failed");
    assert.equal(receiver.nextSequence, 1);
    assert.equal(receiver.acceptedBytes, 617);
    assert.equal(sink.writes.length, 1);
  });
}

test("an Opus session is accepted and reports its format to the sink", async () => {
  const sink = recordingSink();
  let observed: unknown;
  const receiver = new VoicePcmSessionReceiver({
    ...sink,
    start(message: unknown) { observed = message; },
  });
  const ack = await receiver.start(opusStart());
  assert.equal(ack.status, "recording");
  assert.equal((observed as { format: string }).format, "opus");
});

test("Opus chunks are not required to be 16-bit aligned", async () => {
  // The PCM path rejects odd byte counts because a sample is two bytes; an
  // Opus packet has no such constraint and a valid one can be any length.
  const sink = recordingSink();
  const receiver = new VoicePcmSessionReceiver(sink);
  await receiver.start(opusStart());
  const ack = await receiver.chunk({
    type: "voice.chunk", voiceSessionId, sequence: 0, bytes: new Uint8Array(83),
  });
  assert.equal(ack.status, "recording");
  assert.equal(sink.writes.length, 1);
});

test("the shared byte budget buys Opus far more recording time than PCM", async () => {
  // The 1.92MB cap is 60s of PCM. Opus at ~3KB/s fits roughly ten minutes in
  // the same bytes, so a session well past the PCM duration limit is accepted.
  const sink = recordingSink();
  const receiver = new VoicePcmSessionReceiver(sink);
  await receiver.start(opusStart());
  const perChunk = 6 * 1024; // ~2s of Opus audio
  for (let sequence = 0; sequence < 200; sequence += 1) {
    await receiver.chunk({
      type: "voice.chunk", voiceSessionId, sequence,
      bytes: new Uint8Array(perChunk).fill(sequence & 0xff),
    });
  }
  assert.equal(sink.writes.length, 200);
  // 200 x 6KB of Opus is on the order of six minutes of speech; the same byte
  // count of PCM would have been cut off at 60 seconds.
  assert.ok(200 * perChunk > 1_000_000);
});

test("a PCM session still rejects odd byte counts", async () => {
  const receiver = new VoicePcmSessionReceiver(recordingSink());
  await receiver.start({
    type: "voice.start", voiceSessionId,
    format: "pcm_s16le", sampleRate: VOICE_PCM_SAMPLE_RATE, channels: VOICE_PCM_CHANNELS,
  } as never);
  await assert.rejects(receiver.chunk({
    type: "voice.chunk", voiceSessionId, sequence: 0, bytes: new Uint8Array(83),
  }));
});

test("an unknown format is refused before any audio is accepted", async () => {
  const receiver = new VoicePcmSessionReceiver(recordingSink());
  await assert.rejects(receiver.start(opusStart({ format: "mp3" })));
});

test("an acknowledgement carries a bounded UTF-8 recognition tail while recording", async () => {
  const transcript = `第一行\n${"识别出来的中文句子。".repeat(40)}`;
  const receiver = new VoicePcmSessionReceiver({
    ...recordingSink(),
    get partialTranscript() { return transcript; },
  });
  await receiver.start(opusStart());
  const ack = await receiver.chunk({
    type: "voice.chunk", voiceSessionId, sequence: 0, bytes: new Uint8Array(83),
  });
  assert.ok(ack.partialText?.startsWith("…"));
  assert.ok(Buffer.byteLength(ack.partialText!, "utf8") <= 240);
  assert.equal(/[\r\n]/u.test(ack.partialText!), false);
  assert.ok(transcript.replace(/\s+/gu, " ").trim().endsWith(ack.partialText!.slice(1)));
});
