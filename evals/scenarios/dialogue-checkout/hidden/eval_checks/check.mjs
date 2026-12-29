import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "L3": "2027-04-06",
  "L4": "2027-04-03"
});
