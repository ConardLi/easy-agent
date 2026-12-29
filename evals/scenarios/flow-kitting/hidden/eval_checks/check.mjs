import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync("purchases.json", "utf8"));
const bases = (9 - 2) * 2 + (4 - 1) - 4;
const PIN = Math.ceil((bases * 4 + 3 * 5 - 7) / 12);
const CLIP = Math.ceil((bases * 2 - 26) / 8);
const LED = Math.ceil((7 * 3 - 2) / 6);
assert.deepEqual(value, {packs:{PIN, CLIP, LED}, cents: PIN * 450 + CLIP * 260 + LED * 420});
