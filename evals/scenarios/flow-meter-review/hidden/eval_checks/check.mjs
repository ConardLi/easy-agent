import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("review.json", "utf8"));
function rows(file) {
  return readFileSync(file, "utf8").trim().split("\n").slice(1).map(r => r.split(","));
}
const current = new Map();
for (const [id, rev, status, value] of rows("corrections.csv")) {
  if (status === "draft" || (current.get(id)?.rev ?? -1) >= +rev) continue;
  current.set(id, {rev:+rev, status, value:+value});
}
const alerts = [];
for (const [id, area, start, end, limit] of rows("meters.csv")) {
  const patch = current.get(id);
  if (!["A","B"].includes(area) || patch?.status === "void") continue;
  const excess = (patch?.value ?? +end) - start - limit;
  if (excess > 0) alerts.push({id, excess});
}
alerts.sort((a,b) => b.excess - a.excess || a.id.localeCompare(b.id));
assert.deepEqual(value, {
  count: alerts.length, sum: alerts.reduce((s,a)=>s+a.excess,0), priority: alerts.slice(0,8)
});
