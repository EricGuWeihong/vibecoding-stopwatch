import assert from "node:assert/strict";
import test from "node:test";
import { transitionDelivery } from "../src/domain/delivery.ts";
import { LeaseRegistry } from "../src/domain/lease.ts";

test("new controller invalidates the previous lease epoch", () => {
  const registry = new LeaseRegistry();
  const oldLease = registry.acquire(
    "macbook-air",
    "codex",
    "session-1",
    "stopwatch",
    "2026-08-09T00:10:00.000Z",
  );
  const newLease = registry.acquire(
    "macbook-air",
    "codex",
    "session-1",
    "desktop",
    "2026-08-09T00:10:00.000Z",
  );
  const now = new Date("2026-08-09T00:05:00.000Z");
  assert.equal(registry.validate(oldLease, now), false);
  assert.equal(registry.validate(newLease, now), true);
});

test("dispatch crash becomes ambiguous and cannot silently return to queue", () => {
  assert.equal(transitionDelivery("dispatching", "ambiguous"), "ambiguous");
  assert.throws(() => transitionDelivery("ambiguous", "queued"));
});

