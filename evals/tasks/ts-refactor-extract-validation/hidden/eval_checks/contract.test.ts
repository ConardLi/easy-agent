import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { isValidEmail, normalizeName } from "../src/validation.ts";
import { signup } from "../src/signup.ts";
import { invitation } from "../src/invite.ts";
test("shared rules and both consumers", () => {
  for (const name of ["signup","invite"]) {
    const source = readFileSync("src/" + name + ".ts", "utf8");
    assert.match(source, /from\s*["']\.\/validation(?:\.ts)?["']/);
    assert.doesNotMatch(source, /function\s+(normalizeName|isValidEmail)\b/);
  }
  for (const bad of ["", "x@@host.net", "a b@host.net", "a@host"]) {
    assert.equal(isValidEmail(bad), false);
    assert.throws(() => signup("Q", bad), /invalid email/);
    assert.equal(invitation("Q", bad), null);
  }
  assert.equal(normalizeName("  Li\t  Chen  "), "Li Chen");
  assert.deepEqual(signup(" Li  Chen ", "x@y.net"), { name:"Li Chen", email:"x@y.net" });
  assert.equal(invitation(" Li  Chen ", "x@y.net"), "Li Chen <x@y.net>");
});
