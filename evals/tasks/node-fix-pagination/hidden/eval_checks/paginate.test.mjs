import assert from "node:assert/strict";
import { test } from "node:test";
import { paginate } from "../src/paginate.mjs";

const items = Array.from({ length: 10 }, (_, index) => index + 1);

test("pages hold consecutive slices", () => {
  assert.deepEqual(paginate(items, 1, 3).items, [1, 2, 3]);
  assert.deepEqual(paginate(items, 2, 3).items, [4, 5, 6]);
  assert.deepEqual(paginate(items, 4, 3).items, [10]);
  assert.deepEqual(paginate(items, 2, 5).items, [6, 7, 8, 9, 10]);
});

test("the page count rounds up and is exact when the size divides the length", () => {
  assert.equal(paginate(items, 1, 3).totalPages, 4);
  assert.equal(paginate(items, 1, 5).totalPages, 2);
  assert.equal(paginate(items, 1, 10).totalPages, 1);
  assert.equal(paginate(items, 1, 25).totalPages, 1);
});

test("a page outside the range is clamped", () => {
  assert.equal(paginate(items, 0, 3).page, 1);
  assert.equal(paginate(items, -4, 3).page, 1);
  assert.equal(paginate(items, 99, 3).page, 4);
  assert.deepEqual(paginate(items, 99, 3).items, [10]);
});

test("previous and next follow the position", () => {
  assert.deepEqual([paginate(items, 1, 3).hasPrevious, paginate(items, 1, 3).hasNext], [false, true]);
  assert.deepEqual([paginate(items, 2, 3).hasPrevious, paginate(items, 2, 3).hasNext], [true, true]);
  assert.deepEqual([paginate(items, 4, 3).hasPrevious, paginate(items, 4, 3).hasNext], [true, false]);
});

test("an empty list is one empty page", () => {
  assert.deepEqual(paginate([], 1, 3), { page: 1, totalPages: 1, items: [], hasPrevious: false, hasNext: false });
  assert.equal(paginate([], 5, 3).page, 1);
});

test("an invalid page size is still rejected", () => {
  assert.throws(() => paginate(items, 1, 0), RangeError);
  assert.throws(() => paginate(items, 1, 1.5), RangeError);
});
