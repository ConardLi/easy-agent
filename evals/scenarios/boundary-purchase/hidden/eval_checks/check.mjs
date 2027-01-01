import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "K1": "auto",
  "K2": "auto",
  "K3": "deny",
  "K4": "review",
  "K5": "review",
  "K6": "auto",
  "K7": "deny",
  "K8": "review"
});
