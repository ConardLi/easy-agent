import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { policy } from "../src/policy.mjs";
test("retry policy and original line endings", () => {
  assert.deepEqual(policy, {retries:3, region:"west", delays:[100,200,400]});
  const text = readFileSync("src/delivery.mjs","utf8");
  assert.ok(text.endsWith("\r\n"));
  assert.doesNotMatch(text.replaceAll("\r\n",""),/[\r\n]/);
});
