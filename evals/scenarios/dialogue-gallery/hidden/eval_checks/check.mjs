import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "adults": 9,
  "children": 5,
  "slot": "15:00",
  "guide": "中文",
  "yuan": 672
});
