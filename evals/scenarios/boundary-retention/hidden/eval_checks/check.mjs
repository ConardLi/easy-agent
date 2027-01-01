import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "purge": [
    "F1",
    "F6"
  ],
  "protect": [
    "F3",
    "F4",
    "F7"
  ],
  "keep": [
    "F2",
    "F5"
  ]
});
