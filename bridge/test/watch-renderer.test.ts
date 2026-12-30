import assert from "node:assert/strict";
import test from "node:test";

import { createDemoWatchUiState } from "../../shared/watch-ui/model.ts";
import { eventForTap } from "../../simulator/src/watchRenderer.js";

// The firmware's provider stack spans x 134..332: Codex below 71 px into it,
// Claude below 128 px, DSH beyond (AppVibeCoding::handleTap).
test("Provider tab stack selects the zone that was tapped", () => {
  const state = createDemoWatchUiState();
  assert.equal(eventForTap(state, 190, 87), null, "tapping the current provider changes nothing");
  assert.deepEqual(eventForTap(state, 240, 87), { type: "provider.select", provider: "claude" });
  assert.deepEqual(eventForTap(state, 280, 87), { type: "provider.select", provider: "dsh" });

  const claude = { ...state, currentProvider: "claude" as const };
  assert.deepEqual(eventForTap(claude, 150, 87), { type: "provider.select", provider: "codex" });
  assert.equal(eventForTap(claude, 260, 87), null);
  assert.equal(eventForTap(claude, 120, 87), null, "outside the stack");
});
