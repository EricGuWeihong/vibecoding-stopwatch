import assert from "node:assert/strict";
import test from "node:test";

import { createDemoWatchUiState } from "../../shared/watch-ui/model.ts";
import { eventForTap } from "../../simulator/src/watchRenderer.js";

test("Provider segmented switch selects the segment that was tapped", () => {
  const state = createDemoWatchUiState();
  assert.deepEqual(eventForTap(state, 190, 87), { type: "provider.select", provider: "codex" });
  assert.deepEqual(eventForTap(state, 280, 87), { type: "provider.select", provider: "claude" });

  const claude = { ...state, currentProvider: "claude" as const };
  assert.deepEqual(eventForTap(claude, 185, 87), { type: "provider.select", provider: "codex" });
  assert.deepEqual(eventForTap(claude, 260, 87), { type: "provider.select", provider: "claude" });
  assert.equal(eventForTap(claude, 150, 87), null);
});
