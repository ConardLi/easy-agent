import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("rejected.json", "utf8"));
assert.deepEqual(value, ["E04", "E06", "E08", "E09"]);
assert.deepEqual(readFileSync("result.csv", "utf8").trimEnd().split(/\r?\n/), [
  "id,state","K1,delivered","K2,sorted","K3,new"
]);
