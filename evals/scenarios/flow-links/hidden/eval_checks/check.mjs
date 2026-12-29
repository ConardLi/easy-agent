import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const value = JSON.parse(readFileSync(0, "utf8"));
assert.deepEqual(value, {
  "published": [
    "about",
    "glossary",
    "help",
    "leaf",
    "main",
    "manual",
    "news"
  ],
  "blocked": [
    "policy",
    "private"
  ],
  "missing": [
    "guide",
    "old",
    "schedule"
  ]
});
