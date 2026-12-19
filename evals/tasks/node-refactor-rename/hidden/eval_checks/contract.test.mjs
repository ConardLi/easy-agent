import assert from "node:assert/strict";
import test from "node:test";
import * as users from "../src/users.mjs";
import { displayName } from "../src/directory.mjs";
import { archiveLabel } from "../src/archive.mjs";
test("visibility and callers", () => {
  assert.ok(!("getUser" in users));
  assert.equal(users.findUser("a").name, "Ari");
  assert.equal(users.findUser("b"), null);
  assert.equal(users.findUser("b", { includeDeleted: false }), null);
  assert.equal(users.findUser("b", { includeDeleted: true }).name, "Bea");
  assert.equal(users.findUser("none", { includeDeleted: true }), null);
  assert.deepEqual(["a","b","z"].map(displayName), ["Ari","unknown","unknown"]);
  assert.deepEqual(["a","b","z"].map(archiveLabel), ["Ari","Bea (archived)","missing"]);
});
