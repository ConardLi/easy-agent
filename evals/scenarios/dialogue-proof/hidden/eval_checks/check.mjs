import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("approved.json", "utf8"));
const expected = JSON.parse(readFileSync("cards.json", "utf8"));
expected[1].title = "青铜器与山水";
expected[1].credit = "林家捐赠";
assert.deepEqual(value, expected);
