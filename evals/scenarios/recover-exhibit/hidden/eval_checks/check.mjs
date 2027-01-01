import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "versions": {
    "controller": 3,
    "display": 3,
    "audio": 3
  },
  "changes": 2,
  "minutes": 7
});
