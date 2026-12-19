import assert from "node:assert/strict";
import { test } from "node:test";
import { LruCache } from "../src/lru.ts";

test("the least recently used entry is dropped", () => {
  const cache = new LruCache<string, number>(2);
  cache.set("a", 1);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3);
  assert.deepEqual(cache.keys(), ["a", "c"]);
  assert.equal(cache.has("b"), false);
});
