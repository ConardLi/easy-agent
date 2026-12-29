import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "utc": "12:15",
  "end": "13:15",
  "ana": "14:15",
  "bo": "08:15",
  "cai": "20:15"
});
