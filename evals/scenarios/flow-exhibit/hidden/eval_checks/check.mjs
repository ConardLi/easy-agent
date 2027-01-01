import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("excluded.json", "utf8"));
assert.deepEqual(value, ["Q1", "S6", "T3", "Y2"]);
const labels = readFileSync("labels.jsonl","utf8").trim().split(/\r?\n/).map(s=>JSON.parse(s));
assert.deepEqual(labels, [
  {id:"R2", zone:"north", shelf:"N-14", copies:2},
  {id:"R5", zone:"north", shelf:"N-11", copies:1},
  {id:"Q8", zone:"west", shelf:"W-05", copies:3}
]);
