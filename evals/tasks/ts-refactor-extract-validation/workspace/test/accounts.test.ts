import assert from "node:assert/strict";
import { test } from "node:test";
import { invitation } from "../src/invite.ts";
import { signup } from "../src/signup.ts";

test("signup and invitation use the normalized name", () => {
  const name = "  Jo   Park ";
  const email = "jo@example.org";
  assert.deepEqual(signup(name, email), { name: "Jo Park", email });
  assert.equal(invitation(name, email), "Jo Park <jo@example.org>");
});
