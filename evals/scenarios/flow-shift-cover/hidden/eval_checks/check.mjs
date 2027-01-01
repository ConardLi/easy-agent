import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("roster.json", "utf8"));
const offers = readFileSync("offers.csv", "utf8").trim().split("\n").slice(1).map(line => line.split(","));
assert.deepEqual(Object.keys(value).sort(), ["assignments", "cents"]);
assert.deepEqual(Object.keys(value.assignments).sort(), ["S1", "S2", "S3", "S4", "S5"]);
let sum = 0;
const counts = new Map();
let previous;
for (const shift of Object.keys(value.assignments).sort()) {
  const staff = value.assignments[shift];
  const bid = offers.find(([id,key]) => staff===id && shift===key);
  assert.ok(bid, "Unknown bid");
  assert.notEqual(staff, previous, "Rest period violated");
  previous = staff;
  counts.set(staff, (counts.get(staff) ?? 0) + 1);
  assert.ok(counts.get(staff) <= 2, "Too many assignments");
  sum += Number(bid[2]);
}
assert.equal(sum, value.cents);
assert.equal(sum, 11800, "A lower cost roster exists");
