import assert from "node:assert/strict";
import { test } from "node:test";
import { paginate } from "../src/paginate.mjs";

const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

test("the first page holds the first items", () => {
  const result = paginate(items, 1, 3);
  assert.deepEqual(result.items, [1, 2, 3]);
  assert.equal(result.page, 1);
});

test("a partial last page counts as a page", () => {
  assert.equal(paginate(items, 1, 3).totalPages, 4);
  assert.deepEqual(paginate(items, 4, 3).items, [10]);
});
