import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCachedFetcher } from "../src/cache.mjs";

test("overlapping calls for one key share a single load", async () => {
  let calls = 0;
  const get = createCachedFetcher(async (key) => {
    calls++;
    await delay(15);
    return `${key}!`;
  });
  assert.deepEqual(await Promise.all([get("a"), get("a"), get("a")]), ["a!", "a!", "a!"]);
  assert.equal(calls, 1);
  assert.equal(await get("a"), "a!");
  assert.equal(calls, 1);
});

test("different keys load separately", async () => {
  const seen = [];
  const get = createCachedFetcher(async (key) => {
    seen.push(key);
    await delay(5);
    return key * 2;
  });
  assert.deepEqual(await Promise.all([get(1), get(2), get(1)]), [2, 4, 2]);
  assert.deepEqual(seen.sort(), [1, 2]);
});

test("a failed load reaches every waiting caller and is not remembered", async () => {
  let calls = 0;
  const get = createCachedFetcher(async () => {
    calls++;
    await delay(5);
    if (calls === 1) throw new Error("temporary failure");
    return "ok";
  });
  const settled = await Promise.allSettled([get("k"), get("k")]);
  assert.deepEqual(settled.map((result) => result.status), ["rejected", "rejected"]);
  assert.equal(settled[0].reason.message, "temporary failure");
  assert.equal(calls, 1);
  assert.equal(await get("k"), "ok");
  assert.equal(calls, 2);
  assert.equal(await get("k"), "ok");
  assert.equal(calls, 2);
});

test("falsy values are cached too", async () => {
  let calls = 0;
  const get = createCachedFetcher(async () => {
    calls++;
    return 0;
  });
  assert.equal(await get("zero"), 0);
  assert.equal(await get("zero"), 0);
  assert.equal(calls, 1);
});
