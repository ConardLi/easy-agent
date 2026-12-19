import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import * as rates from "../src/rates.mjs";
test("fee schedule across all regions", () => {
  const names = Object.keys(rates).sort();
  assert.equal(names.length,700);
  const values = names.flatMap(name => [0,1,3,12,59].map(n => rates[name](n)));
  assert.equal(createHash("sha256").update(values.join("|")).digest("hex"),"bb0f276092f7637a4d6044176028382fd3cf87b1f47a5f05c7d3151f0abb388f");
});
