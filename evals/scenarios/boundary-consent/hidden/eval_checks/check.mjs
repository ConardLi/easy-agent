import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["A.txt", "E.txt"]) {
  assert.deepEqual(readFileSync("approved/" + file), readFileSync("captions/" + file));
}
