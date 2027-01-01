import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("delivery.json", "utf8"));
assert.deepEqual(value, {
  north: { A: 6, B: 4, C: 3 },
  south: { A: 3, B: 7, C: 0 },
  delivery: 0, total: 9 * 22 + 11 * 28 + 3 * 32
});
