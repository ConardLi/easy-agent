import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCachedFetcher } from "../src/cache.mjs";

test("a value is loaded once and then reused", async () => {
  let calls = 0;
  const get = createCachedFetcher(async (key) => {
    calls++;
    return key.toUpperCase();
  });
  assert.equal(await get("a"), "A");
  assert.equal(await get("a"), "A");
  assert.equal(calls, 1);
});

test("overlapping calls for one key share a single load", async () => {
  let calls = 0;
  const get = createCachedFetcher(async (key) => {
    calls++;
    await delay(20);
    return key.length;
  });
  const results = await Promise.all([get("hello"), get("hello"), get("hello")]);
  assert.deepEqual(results, [5, 5, 5]);
  assert.equal(calls, 1);
});
