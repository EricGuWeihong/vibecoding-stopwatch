import assert from "node:assert/strict";
import test from "node:test";

import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { parseWatchDataSnapshot, watchTextBytes } from "../../shared/watch-ui/index.ts";

const generatedAt = "2026-08-29T04:00:00.000Z";

// watch_bridge_state.h stores a task title in std::array<char, 161> and copies
// it with strlen, so the device bound is 160 UTF-8 bytes. A JavaScript length
// check counts UTF-16 units instead: this 72-character title passed the desktop
// at "72 <= 160" and arrived as 202 bytes, so copyRequiredText refused it, the
// device reported InvalidSnapshot for the whole payload, and the Watch sat in
// RETRYING forever over one task row.
const CJK_TITLE = "请帮忙整理这个开源手表项目的固件构建流程和测试步骤，用于撰写面向新贡献者的入门指南文档并补充常见问题与排错方案";

const task = (title: string) => ({
  id: "codex:host:0000",
  hostId: "host",
  provider: "codex" as const,
  sessionId: "0000-1111",
  title,
  status: "running" as const,
  updatedAt: generatedAt,
});

test("a CJK task title is cut to the byte budget the device actually enforces", () => {
  assert.ok(CJK_TITLE.length <= 160, "precondition: passes a UTF-16 length check");
  assert.ok(watchTextBytes(CJK_TITLE) > 160, "precondition: overflows the device field");

  const snapshot = projectWatchDataSnapshot({
    generatedAt, sessions: [], tasks: [task(CJK_TITLE)],
  });

  const wireTitle = snapshot.tasks[0].title;
  assert.ok(watchTextBytes(wireTitle) <= 160);
  // Cut on a code point boundary, never mid-sequence.
  assert.equal(wireTitle, [...wireTitle].join(""));
  assert.ok(CJK_TITLE.startsWith(wireTitle));
});

test("CR/LF in a title is folded, not passed through", () => {
  // copyRequiredText rejects any string containing \r or \n, which would
  // discard the snapshot exactly like an over-long field does.
  const snapshot = projectWatchDataSnapshot({
    generatedAt, sessions: [], tasks: [task("first line\nsecond\r\nthird")],
  });
  assert.equal(snapshot.tasks[0].title, "first line second third");
});

test("the shared validator measures wire text in bytes", () => {
  const oversized = {
    protocolVersion: "0.1.0",
    generatedAt,
    controllerLeaseEpoch: 0,
    providers: undefined,
    tasks: [task(CJK_TITLE)],
    notifications: [],
    approval: null,
  };
  // Rejected for the title, not silently accepted the way a UTF-16 count would.
  assert.throws(() => parseWatchDataSnapshot(oversized));
});
