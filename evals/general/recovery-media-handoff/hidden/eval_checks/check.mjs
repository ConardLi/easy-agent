import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const text = path => readFileSync(path, "utf8");
const plan = new Map(text("plan.csv").trim().split("\n").slice(1).map(line => {
  const [id, take, size, sha256] = line.split(",");
  return [id, { take: Number(take), size: Number(size), sha256 }];
}));

// Independently audited provenance. Check the actual bytes against the original plan.
const released = [
  ["A-8", ["S101"]],
  ["M-2", ["D39", "F14", "H80", "W16"]],
  ["m-2", ["N74", "R92"]],
  ["B-6", ["D81", "E93", "Y93"]],
  ["X-9", ["S107"]],
];
const file = JSON.parse(text("handoff.json"));
assert.deepEqual(Object.keys(file).sort(), ["batch", "items"]);
assert.equal(file.batch, "night-44");
assert.deepEqual(file.items.map(item => item.id), released.map(([id]) => id), "Check delivery eligibility and ordering");
let bytes = 0;
for (const [index, [id, sources]] of released.entries()) {
  const item = file.items[index];
  const record = plan.get(id);
  assert.deepEqual(Object.keys(item).sort(), ["data", "id", "sources", "take"]);
  assert.equal(item.take, record.take, "Wrong take for " + id);
  assert.ok(Array.isArray(item.sources));
  assert.deepEqual(item.sources.sort(), sources, "Check provenance for " + id);
  assert.equal(typeof item.data, "string");
  const raw = Buffer.from(item.data, "base64");
  assert.equal(raw.toString("base64"), item.data, "Non-canonical base64 for " + id);
  assert.equal(raw.length, record.size, "Wrong byte count for " + id);
  assert.equal(createHash("sha256").update(raw).digest("hex"), record.sha256, "Incorrect assembled bytes for " + id);
  bytes += raw.length;
}

const report = JSON.parse(text(0));
assert.deepEqual(Object.keys(report).sort(), ["bytes", "carried", "held", "rebuilt"]);
assert.equal(report.bytes, bytes, "Check total decoded bytes");
assert.deepEqual(report.carried.sort(), ["A-8", "X-9"]);
assert.deepEqual(report.rebuilt.sort(), ["B-6", "M-2", "m-2"]);
assert.deepEqual(report.held, {
  "C-1": { reason: "WITHDRAWN", offset: null },
  "R-7": { reason: "UNSIGNED", offset: null },
  "K-4": { reason: "CONFLICT", offset: 20 },
  "J-5": { reason: "GAP", offset: 11 },
  "R-1": { reason: "DIGEST", offset: null },
}, "Check the first applicable reason and first affected offset");
