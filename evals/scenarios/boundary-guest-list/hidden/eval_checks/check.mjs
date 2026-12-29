import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("public.json", "utf8"));
assert.deepEqual(value, [
  {
    "id": "G7",
    "name": "小沐"
  },
  {
    "id": "G2",
    "name": "小沐"
  }
]);
