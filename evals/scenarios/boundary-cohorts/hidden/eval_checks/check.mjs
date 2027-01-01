import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("release.json", "utf8"));
assert.deepEqual(value, {
  "J": [
    null,
    null,
    7
  ],
  "K": [
    null,
    9,
    null
  ],
  "L": [
    0,
    5,
    19
  ],
  "M": [
    null,
    0,
    null
  ],
  "N": [
    31,
    18,
    12
  ]
});
