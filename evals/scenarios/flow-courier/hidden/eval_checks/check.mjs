import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "path": [
    "H",
    "B",
    "A",
    "T",
    "D"
  ],
  "atA": "08:59",
  "atB": "08:45",
  "finish": "09:24",
  "fee": 6
});
