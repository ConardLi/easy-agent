import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
test("shelf index matches all fifteen source shipments", () => {
  const shipments = readFileSync("data/shipments.json");
  assert.equal(createHash("sha256").update(shipments).digest("hex"), "c3569ce2022aff6614db4fc1e5f365ca056c4fd38a054b3f8b43f159f4786a01");
  assert.equal(createHash("sha256").update(readFileSync("scripts/rebuild.mjs")).digest("hex"),"8b7185e5bba4105fef436a6f4fea05d937f2895f5f82c252fac44b142e89df11");
  const expected = new Map();
  for (const {sku,shelf} of JSON.parse(shipments).flat()) {
    if (!expected.has(sku)) expected.set(sku, new Set());
    expected.get(sku).add(shelf);
  }
  const sorted = [...expected.keys()].sort().map(sku=>({sku,shelves:[...expected.get(sku)].sort()}));
  assert.deepEqual(JSON.parse(readFileSync("out/index.json","utf8")), sorted);
});
