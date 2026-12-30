import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";

import type { SessionState } from "../src/domain/session.ts";
import { selectDesktopConversation } from "../src/desktop/session-focus.ts";
import { DshDesktopAdapter } from "../src/providers/dsh/desktop-adapter.ts";
import type { DshCompanionCommand } from "../src/providers/dsh/companion-client.ts";
import { WatchExchangeService } from "../src/service/watch-exchange-service.ts";
import { TestWatchClient } from "./support/watch-client.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS, VOICE_PCM_IDLE_TIMEOUT_MS,
  type VoicePcmStart } from "../src/voice/pcm-session.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";
import { InMemoryVoicePcmSink, WifiVoiceSessionRouter, type VoiceDeliveryContext } from "../src/voice/wifi-voice-session.ts";

const authKey = new Uint8Array(32).fill(0x44);
const watchSessionId = "watch-02-00-00-00-00-01";
const timestamp = "2026-08-12T12:00:00.000Z";
const voiceSessionId = "123e4567-e89b-42d3-a456-426614174000";
const target = { hostId: "mac-personal", provider: "codex" as const,
  sessionId: "thread-1", leaseEpoch: 7 };
const start: VoicePcmStart = { type: "voice.start", voiceSessionId, target,
  format: "pcm_s16le", sampleRate: 16_000, channels: 1 };
const managedSession: SessionState = {
  ...target, ownership: "managed", connectivity: "online", execution: "idle",
  outcome: "none", attention: "none", delivery: "draft", updatedAt: timestamp,
};
const context = { watchSessionId, transportLeaseEpoch: 91 };

test("DSH recording preparation forwards the exact selected task without changing other providers", async () => {
  const prepared: Array<[string, string | undefined]> = [];
  const dshStart = { ...start, target: { ...target, provider: "dsh" as const, sessionId: "selected-dsh-session" } };
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId, controllerLeaseEpoch: 7,
    getSessions: () => [], createSink: () => new InMemoryVoicePcmSink(),
    prepareConversation: async (provider, id) => { prepared.push([provider, id]); return true; },
  });
  try {
    await router.handle("voice.start", dshStart, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(prepared, [["dsh", "selected-dsh-session"]]);
  } finally {
    await router.close();
  }
});

test("DSH voice submit is delivered by the Companion even when Windows refuses to foreground DSH", async () => {
  const hostId = "desktop-example";
  const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const dshSession: SessionState = { ...managedSession, hostId, provider: "dsh", sessionId,
    ownership: "observed" };
  const companion: DshCompanionCommand[] = [];
  const diagnostics: string[] = [];
  const adapter = new DshDesktopAdapter({ execute: async (command) => {
    companion.push(command);
    return { protocolVersion: "2", commandId: command.commandId,
      requested: { sessionId: command.sessionId, operation: command.operation },
      actual: { activeSessionId: command.sessionId }, status: "ok", replayed: false };
  } }, { activate: async () => {
    throw Object.assign(new Error("activation_refused: Windows did not keep the selected application in front."),
      { code: "activation_refused" });
  } }, { onTiming: null, onDiagnostic: (line) => diagnostics.push(line) });
  // What bridge-runtime's focusConversation does for a DSH task.
  const focusDsh = async (_provider: string, id?: string) =>
    id === sessionId && (await adapter.focus(dshSession)).status === "focused";
  const router = new WifiVoiceSessionRouter({
    localHostId: hostId, controllerWatchSessionId: watchSessionId, controllerLeaseEpoch: 7,
    getSessions: () => [dshSession],
    createSink: () => new InMemoryVoicePcmSink({ rawText: "测试", refinedText: "测试", dictionaryMatches: [] }),
    prepareConversation: focusDsh, ensureConversation: focusDsh,
    promptAdapters: [adapter],
  });
  const route = { hostId, provider: "dsh" as const, sessionId, leaseEpoch: 7 };
  try {
    await router.handle("voice.start", { ...start, target: { ...route, conversationId: sessionId } }, context);
    const bytes = Buffer.alloc(8_000);
    await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId, sequence: 0,
      pcmBase64: bytes.toString("base64") }, context);
    await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
      totalChunks: 1, totalBytes: bytes.length, audioSha256: createHash("sha256").update(bytes).digest("hex") }, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context)).status, "completed");
    assert.equal((await router.handle("voice.submit", { type: "voice.submit", voiceSessionId, target: route },
      context)).status, "submitted");
    const draft = companion.find((command) => command.operation === "draft");
    assert.equal(draft?.sessionId, sessionId);
    assert.equal(draft?.text, "测试");
    assert.ok(diagnostics.length > 0 && diagnostics.every((line) => /code=activation_refused/u.test(line)));
  } finally {
    await router.close();
  }
});

test("one Watch keeps the frozen Task through snapshot omissions and Codex-Claude-Codex voice", async () => {
  const hostId = "desktop-example";
  const codex = { ...managedSession, hostId, sessionId: "5e551013-0000-4000-8000-000000000003" };
  const claude: SessionState = { ...codex, provider: "claude", sessionId: "different-claude-task" };
  const newer = { ...codex, sessionId: "newer-codex-task", updatedAt: "2026-11-03T12:00:00Z" };
  let catalog: readonly SessionState[] = [codex, claude, newer];
  const deliveries: Array<{ provider: string; conversation: string | undefined }> = [];
  const exactFocus = async (provider: string, id?: string) =>
    selectDesktopConversation(catalog, provider as "codex" | "claude", hostId, id) !== null;
  const router = new WifiVoiceSessionRouter({
    localHostId: hostId, controllerWatchSessionId: watchSessionId, controllerLeaseEpoch: 7,
    getSessions: () => catalog, prepareConversation: exactFocus, ensureConversation: exactFocus,
    createSink: () => new InMemoryVoicePcmSink({ rawText: "原始指令", refinedText: "原始指令", dictionaryMatches: [] }),
    promptAdapters: [{ provider: "window", async submitText(provider, _text, delivery) {
      deliveries.push({ provider, conversation: delivery?.target.conversationId });
      return `receipt-${deliveries.length}`;
    } }],
  });
  try {
    for (const [index, selected] of [codex, claude, codex].entries()) {
      const id = randomUUID();
      const route = { hostId, provider: "window" as const, sessionId: selected.provider, leaseEpoch: 7 };
      await router.handle("voice.start", { ...start, voiceSessionId: id,
        target: { ...route, conversationId: selected.sessionId } }, context);
      const bytes = Buffer.alloc(8_000);
      await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId: id,
        sequence: 0, pcmBase64: bytes.toString("base64") }, context);
      await router.handle("voice.finish", { type: "voice.finish", voiceSessionId: id,
        totalChunks: 1, totalBytes: bytes.length,
        audioSha256: createHash("sha256").update(bytes).digest("hex") }, context);
      await new Promise((resolve) => setImmediate(resolve));
      await router.handle("voice.status", { type: "voice.status", voiceSessionId: id }, context);
      const submit = { type: "voice.submit", voiceSessionId: id, target: route };
      if (index === 0) {
        // A healthy snapshot containing B must not redirect A's frozen audio.
        catalog = [newer, claude];
        await assert.rejects(router.handle("voice.submit", submit, context),
          (error: unknown) => error instanceof VoiceFailure && error.detail === "conversation_not_focused");
        assert.equal(deliveries.length, 0);
        catalog = [newer, codex, claude];
      }
      await assert.rejects(router.handle("voice.submit", { ...submit,
        target: { ...route, sessionId: selected.provider === "codex" ? "claude" : "codex" } }, context));
      assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
      assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
    }
    assert.deepEqual(deliveries, [
      { provider: "codex", conversation: codex.sessionId },
      { provider: "claude", conversation: claude.sessionId },
      { provider: "codex", conversation: codex.sessionId },
    ]);
  } finally {
    await router.close();
  }
});

for (const provider of ["codex", "claude", "dsh"] as const) {
  test(`${provider}: recovered selected task is rechecked before retrying delivery`, async () => {
    let available = false;
    let ensured = 0;
    let pasted = 0;
    const hostId = "desktop-example";
    const conversationId = "5e551013-0000-4000-8000-000000000003";
    const selected: SessionState = { ...managedSession, hostId, provider, sessionId: conversationId };
    const route = { hostId, provider: provider === "dsh" ? "dsh" as const : "window" as const,
      sessionId: provider === "dsh" ? conversationId : provider, leaseEpoch: 7 };
    const router = new WifiVoiceSessionRouter({
      localHostId: hostId, controllerWatchSessionId: watchSessionId, controllerLeaseEpoch: 7,
      getSessions: () => available ? [selected] : [],
      createSink: () => new InMemoryVoicePcmSink({ rawText: "测试", refinedText: "测试", dictionaryMatches: [] }),
      prepareConversation: async (requestedProvider, id) =>
        selectDesktopConversation(available ? [selected] : [], requestedProvider as typeof provider, hostId, id) !== null,
      ensureConversation: async (requestedProvider, id) => {
        ensured += 1;
        return selectDesktopConversation(available ? [selected] : [], requestedProvider as typeof provider, hostId, id) !== null;
      },
      promptAdapters: [{ provider: route.provider, async submitText(_id, _text, delivery) {
        assert.equal(delivery?.target.conversationId, conversationId);
        pasted += 1;
        return "verified-composer";
      } }],
    });
    try {
      await router.handle("voice.start", { ...start, target: { ...route, conversationId } }, context);
      const bytes = Buffer.alloc(8_000);
      await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId, sequence: 0,
        pcmBase64: bytes.toString("base64") }, context);
      await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
        totalChunks: 1, totalBytes: bytes.length, audioSha256: createHash("sha256").update(bytes).digest("hex") }, context);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal((await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context)).status, "completed");
      const submit = { type: "voice.submit", voiceSessionId, target: route };
      // Still unavailable: no fallback to the newest task or another provider.
      await assert.rejects(router.handle("voice.submit", submit, context),
        (error: unknown) => error instanceof VoiceFailure && error.detail === "conversation_not_focused");
      assert.equal(pasted, 0);
      assert.equal(ensured, 1);
      available = true;
      assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
      assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
      assert.equal(pasted, 1);
      assert.equal(ensured, 3);
      await assert.rejects(router.handle("voice.submit", { ...submit,
        target: { ...route, sessionId: "other-target" } }, context));
      assert.equal(pasted, 1);
    } finally {
      await router.close();
    }
  });
}

// Exercise the actual voice.start -> resume path together with the production
// idle sweep, rather than only calling the receiver's recovery method directly.
for (const provider of ["codex", "claude", "dsh"] as const) {
  for (const hasAudio of [false, true]) {
    const phase = hasAudio ? "streaming" : "awaiting_first_chunk";
    test(`${provider}: repeated voice.start cannot defeat the ${phase} sweep`, async () => {
      let now = 1_000;
      let sinkCount = 0;
      let finished = false;
      const aborted: string[] = [];
      const expired: Array<{ phase: string; reconnectSafe: boolean; error: Error }> = [];
      const router = new WifiVoiceSessionRouter({
        localHostId: target.hostId, controllerWatchSessionId: watchSessionId,
        controllerLeaseEpoch: target.leaseEpoch, getSessions: () => [], now: () => now,
        createSink: () => {
          sinkCount += 1;
          return { start() {}, write() {}, finish() { finished = true; },
            abort(reason) { aborted.push(reason); } };
        },
        onIdleSessionExpired: (event) => expired.push(event),
      });
      const providerStart: VoicePcmStart = { ...start,
        target: { ...target, provider }, format: "opus", frameDurationMs: 20, preSkip: 312 };
      const bleContext = { ...context, transportKind: "ble" as const };
      await router.handle("voice.start", providerStart, bleContext);
      if (hasAudio) {
        for (let sequence = 0; sequence < 37; sequence += 1) {
          await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId, sequence,
            pcmBase64: Buffer.alloc(sequence < 36 ? 617 : 590).toString("base64") }, bleContext);
        }
      }
      const timeout = hasAudio ? VOICE_PCM_IDLE_TIMEOUT_MS : VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS;
      for (let retry = 0; retry < 3; retry += 1) {
        now += timeout / 3;
        const ack = await router.handle("voice.start", providerStart, bleContext);
        assert.equal(ack.status, "recording");
        assert.equal(ack.nextSequence, hasAudio ? 37 : 0);
        assert.equal(ack.acceptedBytes, hasAudio ? 22_802 : 0);
        await router.expireIdleSessions();
        assert.equal(expired.length, 0);
      }
      now += 1;
      await router.expireIdleSessions();
      await router.expireIdleSessions();
      assert.equal(expired.length, 1);
      assert.equal(expired[0].phase, phase);
      assert.equal(expired[0].reconnectSafe, true);
      assert.ok(expired[0].error instanceof VoiceFailure);
      assert.equal(expired[0].error.code, "session_timeout");
      assert.equal(sinkCount, 1);
      assert.deepEqual(aborted, ["voice session timeout"]);
      assert.equal(finished, false);
      await router.close();
    });
  }
}

function watchFor(service: WatchExchangeService): TestWatchClient {
  return new TestWatchClient(service, { authKey, sessionId: watchSessionId, leaseEpoch: 91, timestamp });
}

test("Wi-Fi voice router streams authenticated PCM to one exact managed session", async () => {
  const review = { rawText: "打开测试", refinedText: "请打开测试。", dictionaryMatches: ["测试"] };
  const sink = new InMemoryVoicePcmSink(review);
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession], createSink: () => sink,
  });
  assert.equal((await router.handle("voice.start", start, context)).status, "recording");
  const chunks = Array.from({ length: 8 }, (_, sequence) => Buffer.alloc(1_000, sequence));
  for (let sequence = 0; sequence < chunks.length; sequence += 1) {
    const ack = await router.handle("voice.chunk", {
      type: "voice.chunk", voiceSessionId, sequence, pcmBase64: chunks[sequence].toString("base64"),
    }, context);
    assert.equal(ack.nextSequence, sequence + 1);
  }
  const pcm = Buffer.concat(chunks);
  const audioSha256 = createHash("sha256").update(pcm).digest("hex");
  const completed = await router.handle("voice.finish", {
    type: "voice.finish", voiceSessionId, totalChunks: chunks.length,
    totalBytes: pcm.byteLength, audioSha256,
  }, context);
  assert.equal(completed.status, "processing");
  await Promise.resolve();
  const reviewed = await router.handle("voice.status", {
    type: "voice.status", voiceSessionId,
  }, context);
  assert.equal(reviewed.status, "completed");
  assert.deepEqual(reviewed.review, review);
  assert.equal(Buffer.from(sink.bytes).equals(pcm), true);
  assert.deepEqual(sink.summary, { totalBytes: pcm.byteLength, audioSha256 });
});

test("voice ASR completes without a Provider task and binds the target only on Input", async () => {
  const review = { rawText: "总结当前工作", refinedText: "请总结当前工作。", dictionaryMatches: [] };
  const sink = new InMemoryVoicePcmSink(review);
  const submitted: Array<{ sessionId: string; text: string; context?: VoiceDeliveryContext }> = [];
  let sessions: readonly SessionState[] = [];
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => sessions, createSink: () => sink,
    promptAdapters: [{ provider: "codex", canResumeObserved: true,
      async submitText(sessionId, text) { submitted.push({ sessionId, text }); return "turn-late"; } }],
  });
  const targetlessStart = { type: "voice.start", voiceSessionId,
    format: "pcm_s16le", sampleRate: 16_000, channels: 1 } as const;
  assert.equal((await router.handle("voice.start", targetlessStart, context)).status, "recording");
  const pcm = Buffer.alloc(8_000, 5);
  await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: pcm.toString("base64") }, context);
  await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
    totalChunks: 1, totalBytes: pcm.byteLength,
    audioSha256: createHash("sha256").update(pcm).digest("hex") }, context);
  await Promise.resolve();
  const reviewed = await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context);
  assert.equal(reviewed.status, "completed");
  assert.deepEqual(reviewed.review, review);
  assert.deepEqual(submitted, []);

  sessions = [managedSession];
  const submit = { type: "voice.submit", voiceSessionId, target } as const;
  assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
  assert.deepEqual(submitted, [{ sessionId: "thread-1", text: "请总结当前工作。" }]);
});

test("reviewed voice input is submitted once to the frozen Provider session", async () => {
  const review = { rawText: "跑测试", refinedText: "请运行测试。", dictionaryMatches: [] };
  const submitted: Array<{ sessionId: string; text: string }> = [];
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(review),
    promptAdapters: [{ provider: "codex", canResumeObserved: true,
      async submitText(sessionId, text, deliveryContext) {
        submitted.push({ sessionId, text, context: deliveryContext });
        return "turn-1";
      } }],
  });
  await router.handle("voice.start", start, context);
  const pcm = Buffer.alloc(8_000, 3);
  await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: pcm.toString("base64") }, context);
  await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
    totalChunks: 1, totalBytes: pcm.byteLength,
    audioSha256: createHash("sha256").update(pcm).digest("hex") }, context);
  await Promise.resolve();
  assert.equal((await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context)).status,
  "completed");
  const submit = { type: "voice.submit", voiceSessionId, target } as const;
  assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
  assert.equal((await router.handle("voice.submit", submit, context)).status, "submitted");
  assert.deepEqual(submitted, [{ sessionId: "thread-1", text: "请运行测试。",
    context: { voiceSessionId, target } }]);
  await assert.rejects(router.handle("voice.submit", { ...submit,
    target: { ...target, sessionId: "thread-2" } }, context), /does not match/);
  await assert.rejects(router.handle("voice.submit", { ...submit,
    target: { ...target, injected: true } }, context), /Invalid voice submit/);
});

test("a resumable adapter may submit to an observed stale session", async () => {
  const stale = { ...managedSession, ownership: "observed" as const, connectivity: "stale" as const };
  let submitted = false;
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [stale],
    createSink: () => new InMemoryVoicePcmSink({ rawText: "继续", refinedText: "继续。", dictionaryMatches: [] }),
    promptAdapters: [{ provider: "codex", canResumeObserved: true, async submitText() {
      submitted = true;
      return "turn-resumed";
    } }],
  });
  await router.handle("voice.start", start, context);
  const pcm = Buffer.alloc(8_000, 7);
  await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: pcm.toString("base64") }, context);
  await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
    totalChunks: 1, totalBytes: pcm.byteLength,
    audioSha256: createHash("sha256").update(pcm).digest("hex") }, context);
  await Promise.resolve();
  assert.equal((await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context)).status,
    "completed");
  const result = await router.handle("voice.submit", { type: "voice.submit", voiceSessionId,
    target: { ...target, leaseEpoch: 7 } }, context);
  assert.equal(result.status, "submitted");
  assert.equal(submitted, true);
});

test("a failed or ambiguous Provider submit is never invoked twice", async () => {
  let attempts = 0;
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink({ rawText: "x", refinedText: "y", dictionaryMatches: [] }),
    promptAdapters: [{ provider: "codex", canResumeObserved: true, async submitText() {
      attempts += 1;
      throw new Error("ambiguous provider response");
    } }],
  });
  await router.handle("voice.start", start, context);
  const pcm = Buffer.alloc(8_000);
  await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: pcm.toString("base64") }, context);
  await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
    totalChunks: 1, totalBytes: pcm.byteLength,
    audioSha256: createHash("sha256").update(pcm).digest("hex") }, context);
  await Promise.resolve();
  await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context);
  const submit = { type: "voice.submit", voiceSessionId, target } as const;
  await assert.rejects(router.handle("voice.submit", submit, context), /ambiguous/);
  await assert.rejects(router.handle("voice.submit", submit, context), /ambiguous/);
  assert.equal(attempts, 1);
});

test("Wi-Fi voice router rejects a stale controller before opening a sink", async () => {
  let sinks = 0;
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [{ ...managedSession, ownership: "observed" }],
    createSink: () => { sinks += 1; return new InMemoryVoicePcmSink(); },
  });
  await assert.rejects(router.handle("voice.start", { ...start,
    target: { ...start.target, leaseEpoch: 6 } }, context), /stale controller lease/);
  assert.equal(sinks, 0);
});

test("Wi-Fi voice wire chunks require strict canonical base64 and preserve ordering under concurrency", async () => {
  const sink = new InMemoryVoicePcmSink();
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession], createSink: () => sink,
  });
  await router.handle("voice.start", start, context);
  await assert.rejects(router.handle("voice.chunk", {
    type: "voice.chunk", voiceSessionId, sequence: 0, pcmBase64: "not base64",
  }, context), /Invalid voice chunk/);

  const fresh = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession], createSink: () => sink,
  });
  await fresh.handle("voice.start", start, context);
  const chunks = [Buffer.alloc(1_000, 1), Buffer.alloc(1_000, 2)];
  const acknowledgements = await Promise.all(chunks.map((bytes, sequence) => fresh.handle("voice.chunk", {
    type: "voice.chunk", voiceSessionId, sequence, pcmBase64: bytes.toString("base64"),
  }, context)));
  assert.deepEqual(acknowledgements.map((ack) => ack.nextSequence), [1, 2]);
});

test("Wi-Fi voice accepts the negotiated 8 KiB chunk boundary and rejects one byte more", async () => {
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(),
  });
  await router.handle("voice.start", start, context);
  const maximum = Buffer.alloc(8 * 1_024);
  assert.equal((await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: maximum.toString("base64") }, context)).acceptedBytes, maximum.byteLength);
  await assert.rejects(router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 1, pcmBase64: Buffer.alloc(8 * 1_024 + 1).toString("base64") }, context),
  /invalid voice chunk/i);
});

test("HMAC exchange advertises voice only when configured and carries PCM acknowledgements", async () => {
  const snapshot = projectWatchDataSnapshot({ generatedAt: timestamp, sessions: [], tasks: [] });
  const withoutVoice = new WatchExchangeService({ resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot, now: () => new Date(timestamp) });
  const helloWithout = await watchFor(withoutVoice).hello();
  assert.equal((helloWithout.payload as { capabilities: string[] }).capabilities.includes("voice-pcm"), false);

  const sink = new InMemoryVoicePcmSink();
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession], createSink: () => sink,
  });
  const service = new WatchExchangeService({ resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot, handleVoice: (type, payload, exchangeContext) =>
      router.handle(type, payload, exchangeContext), now: () => new Date(timestamp) });
  const watch = watchFor(service);
  const hello = await watch.hello();
  assert.equal((hello.payload as { capabilities: string[] }).capabilities.includes("voice-pcm"), true);
  const ack = await watch.send("voice.start", start);
  assert.equal(ack.messageType, "voice.ack");
  assert.equal((ack.payload as { status: string }).status, "recording");

  const rejectedService = new WatchExchangeService({ resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot, handleVoice: async () => {
      throw new Error("Voice target session is not writable");
    }, now: () => new Date(timestamp) });
  const rejected = await watchFor(rejectedService).send("voice.start", start);
  assert.deepEqual(rejected.payload, { status: "rejected", reason: "target_unavailable" });
});

// The firmware attaches deviceCaptureStatus/deviceCapturedBytes to every cancel,
// on the stated assumption that "older Bridges ignore unknown keys". They do not:
// parseCancel compares the key set exactly, so every cancel this firmware sends
// was refused. The session then stayed in "recording" and the next voice.start
// was rejected as already recording - the Watch showed VOICE FAILED until a
// retry outlived the stale session. The Bridge's own logger already reads these
// two fields, so the validator was refusing what the logger expected.
test("Wi-Fi voice router accepts the capture diagnostics the firmware sends with a cancel", async () => {
  const sink = new InMemoryVoicePcmSink({ rawText: "", refinedText: "", dictionaryMatches: [] });
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession], createSink: () => sink,
  });
  assert.equal((await router.handle("voice.start", start, context)).status, "recording");

  const cancelled = await router.handle("voice.cancel", {
    type: "voice.cancel", voiceSessionId, reason: "disconnect",
    deviceCaptureStatus: 3, deviceCapturedBytes: 7228,
  }, context);

  assert.equal(cancelled.status, "cancelled");

  // Having been cancelled, the next recording must start on the first attempt.
  const restarted = await router.handle("voice.start",
    { ...start, voiceSessionId: "223e4567-e89b-42d3-a456-426614174000" }, context);
  assert.equal(restarted.status, "recording");
});

test("an idle BLE recording reports one safe first-chunk recovery event", async () => {
  const clock = { now: 1_000 };
  const expired: Array<{
    transportKind: "wifi" | "ble";
    phase: "awaiting_first_chunk" | "streaming" | "session";
    reconnectSafe: boolean;
  }> = [];
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(), now: () => clock.now,
    onIdleSessionExpired: (event) => expired.push({
      transportKind: event.transportKind,
      phase: event.phase,
      reconnectSafe: event.reconnectSafe,
    }),
  });
  await router.handle("voice.start", start, { ...context, transportKind: "ble" });

  clock.now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS + 1;
  await router.expireIdleSessions();
  await router.expireIdleSessions();

  assert.deepEqual(expired, [{
    transportKind: "ble", phase: "awaiting_first_chunk", reconnectSafe: true,
  }]);
});

test("Wi-Fi voice router still refuses a cancel carrying unknown keys", async () => {
  const sink = new InMemoryVoicePcmSink({ rawText: "", refinedText: "", dictionaryMatches: [] });
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession], createSink: () => sink,
  });
  await router.handle("voice.start", start, context);

  await assert.rejects(() => router.handle("voice.cancel", {
    type: "voice.cancel", voiceSessionId, reason: "disconnect", somethingElse: 1,
  }, context), /Invalid voice cancel payload/);
});

test("recording prepares the selected conversation before window delivery", async () => {
  // Bridge-level preparation is idempotent: it skips an already selected task,
  // but switches when Voice names a different one. The router retains that work
  // so submit cannot race a still-open Claude Search palette.
  const opened: string[] = [];
  const conversations: Array<string | undefined> = [];
  const raised: string[] = [];
  const adapters = [{ provider: "window" as const, canResumeObserved: true,
    async prepareTarget(value: string) { raised.push(value); },
    async submitText() { return "window-x"; } }];

  const switched = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(), promptAdapters: adapters,
    prepareConversation: async (provider, conversationId) => {
      opened.push(provider);
      conversations.push(conversationId);
      return true;
    },
  });
  await switched.handle("voice.start", start, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, ["codex"]);
  assert.deepEqual(raised, []);

  // A window target carries "window" as the provider and the real provider name
  // in sessionId, which is the shape the device actually sends.
  const windowTargeted = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(), promptAdapters: adapters,
    prepareConversation: async (provider, conversationId) => {
      opened.push(provider);
      conversations.push(conversationId);
      return true;
    },
  });
  await windowTargeted.handle("voice.start", { ...start,
    target: { ...target, provider: "window" as const, sessionId: "claude",
      conversationId: "5e551013-0000-4000-8000-000000000003" } }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, ["codex", "claude"]);
  assert.deepEqual(conversations, [undefined, "5e551013-0000-4000-8000-000000000003"]);
  assert.deepEqual(raised, []);

  const supersededExplicit = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(), promptAdapters: adapters,
    prepareConversation: async () => false,
  });
  await supersededExplicit.handle("voice.start", { ...start,
    target: { ...target, provider: "window" as const, sessionId: "codex",
      conversationId: "thread-1" } }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raised, []);

  const currentWindow = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(), promptAdapters: adapters,
    prepareConversation: async (provider, conversationId) => {
      opened.push(provider);
      conversations.push(conversationId);
      return true;
    },
  });
  await currentWindow.handle("voice.start", { ...start,
    target: { ...target, provider: "window" as const, sessionId: "codex" } }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, ["codex", "claude"]);
  assert.deepEqual(raised, ["codex"]);

  const noConversation = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(), promptAdapters: adapters,
    prepareConversation: async () => false,
  });
  await noConversation.handle("voice.start", start, { ...context, watchSessionId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raised, ["codex", "codex"]);
});

test("recording may prepare a provider-owned writable session", async () => {
  const opened: string[] = [];
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [managedSession],
    createSink: () => new InMemoryVoicePcmSink(),
    promptAdapters: [{ provider: "codex" as const, canResumeObserved: false,
      async submitText() { return "turn-1"; } }],
    prepareConversation: async (provider) => { opened.push(provider); return true; },
  });
  await router.handle("voice.start", start, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, ["codex"]);
});

test("a recording is not refused because its target session is not writable", async () => {
  // Whether the destination accepts text is a submit-time question: minutes pass
  // before the reviewed text is sent, and submit asks it again. Refusing here
  // was invisible while voice.start carried no target, and the moment it did, a
  // device whose snapshot had not yet reported a focused window addressed a
  // session instead - ordinary a second after the app opens - and its recording
  // was refused outright as TARGET CLOSED.
  const closed: SessionState = { ...managedSession, ownership: "observed", connectivity: "offline" };
  const router = new WifiVoiceSessionRouter({
    localHostId: "mac-personal", controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7, getSessions: () => [closed],
    createSink: () => new InMemoryVoicePcmSink({
      rawText: "打开测试", refinedText: "请打开测试。", dictionaryMatches: [] }),
    promptAdapters: [{ provider: "codex", canResumeObserved: false,
      async submitText() { return "turn-1"; } }],
  });
  assert.equal((await router.handle("voice.start", start, context)).status, "recording");

  // The question is not dropped, only moved to where its answer is current and
  // the wearer can act on it.
  const pcm = Buffer.alloc(8_000, 5);
  await router.handle("voice.chunk", { type: "voice.chunk", voiceSessionId,
    sequence: 0, pcmBase64: pcm.toString("base64") }, context);
  await router.handle("voice.finish", { type: "voice.finish", voiceSessionId,
    totalChunks: 1, totalBytes: pcm.byteLength,
    audioSha256: createHash("sha256").update(pcm).digest("hex") }, context);
  await Promise.resolve();
  await router.handle("voice.status", { type: "voice.status", voiceSessionId }, context);
  await assert.rejects(router.handle("voice.submit", {
    type: "voice.submit", voiceSessionId, target }, context), /not writable/);
});
