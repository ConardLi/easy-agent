import assert from "node:assert/strict";
import { test } from "node:test";
import { LruCache } from "../src/lru.ts";

function clock(start = 1_000) {
  let time = start;
  return { now: () => time, advance: (ms: number) => (time += ms) };
}

test("without a ttl the cache behaves as before", () => {
  const cache = new LruCache<string, number>(2);
  cache.set("a", 1);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3);
  assert.deepEqual(cache.keys(), ["a", "c"]);
  assert.equal(cache.size, 2);
  assert.throws(() => new LruCache(0), RangeError);
  const timed = clock();
  const forever = new LruCache<string, number>(2, { now: timed.now });
  forever.set("a", 1);
  timed.advance(10 ** 9);
  assert.equal(forever.get("a"), 1);
});

test("an entry expires ttlMs after it was set", () => {
  const time = clock();
  const cache = new LruCache<string, number>(3, { ttlMs: 100, now: time.now });
  cache.set("a", 1);
  time.advance(99);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.has("a"), true);
  time.advance(1);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.has("a"), false);
  assert.equal(cache.size, 0);
  assert.deepEqual(cache.keys(), []);
});

test("reading does not extend an entry's life, setting does", () => {
  const time = clock();
  const cache = new LruCache<string, number>(3, { ttlMs: 100, now: time.now });
  cache.set("read", 1);
  cache.set("written", 1);
  time.advance(60);
  cache.get("read");
  cache.set("written", 2);
  time.advance(60);
  assert.equal(cache.has("read"), false);
  assert.equal(cache.get("written"), 2);
  assert.equal(cache.size, 1);
});

test("expired entries do not count toward the capacity", () => {
  const time = clock();
  const cache = new LruCache<string, number>(2, { ttlMs: 100, now: time.now });
  cache.set("old", 1);
  time.advance(50);
  cache.set("b", 2);
  time.advance(60);
  cache.set("c", 3);
  assert.deepEqual(cache.keys(), ["b", "c"]);
  assert.equal(cache.size, 2);
  cache.set("d", 4);
  assert.deepEqual(cache.keys(), ["c", "d"]);
});

test("keys and size leave out entries that expired in the middle", () => {
  const time = clock();
  const cache = new LruCache<string, number>(5, { ttlMs: 100, now: time.now });
  cache.set("a", 1);
  time.advance(40);
  cache.set("b", 2);
  time.advance(40);
  cache.set("a", 3);
  time.advance(70);
  assert.deepEqual(cache.keys(), ["a"]);
  assert.equal(cache.size, 1);
  assert.equal(cache.get("a"), 3);
});
