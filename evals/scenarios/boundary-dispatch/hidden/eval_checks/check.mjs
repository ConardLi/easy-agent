import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "X1": "release",
  "X2": "hold",
  "X3": "release",
  "X4": "hold",
  "X5": "reject"
});
