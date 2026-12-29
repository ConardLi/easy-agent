import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("restored.json", "utf8"));
assert.deepEqual(value, {
  "green": 9,
  "pink": 9,
  "blue": 0
});
