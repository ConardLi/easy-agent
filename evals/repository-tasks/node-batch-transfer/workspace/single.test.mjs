import { test } from "node:test";
import assert from "node:assert/strict";
import { submit } from "./src/depot.mjs";

test("the UI observes a successful single move and rejects its replay", () => {
  const state = { bins: [
    { site: "a", sku: "S", qty: 3, reserved: 1 },
    { site: "b", sku: "S", qty: 1, reserved: 0 },
  ], journal: [] };
  const [a, b] = state.bins;
  const move = { id: "m1", from: "a", to: "b", sku: "S", qty: 2 };
  assert.deepEqual(submit(state, move), { ok: true, id: "m1" });
  assert.deepEqual(submit(state, move), { ok: false, code: "DUPLICATE" });
  assert.deepEqual([a.qty, b.qty], [1, 3]);
  assert.deepEqual(state.journal, [move]);
});
