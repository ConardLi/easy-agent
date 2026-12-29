import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("summary.json", "utf8"));
const log = readFileSync("ledger.jsonl","utf8").trim().split(/\r?\n/).map(s=>JSON.parse(s));
assert.deepEqual(log, [
  {id:"L1",state:"accepted"}, {id:"L2",state:"accepted"}, {id:"L4",state:"unavailable"},
  {id:"L4",state:"accepted"}, {id:"L6",state:"accepted"}
]);
assert.deepEqual(value, {onboard:["L1","L2","L4","L6"], waiting:["L5"], remaining:0});
