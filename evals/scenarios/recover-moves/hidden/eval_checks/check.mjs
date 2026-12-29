import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("status.json", "utf8"));
import { existsSync } from "node:fs";
assert.deepEqual(value, { M1:"moved", M2:"done", M3:"duplicate", M4:"conflict", M5:"missing", M6:"conflict" });
assert.equal(existsSync("in/a.txt"), false);
assert.equal(readFileSync("out/a.txt","utf8"), "alpha\n");
