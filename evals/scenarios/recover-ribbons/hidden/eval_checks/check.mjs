import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const actual = readFileSync("captions.txt");
assert.deepEqual(actual, Buffer.from("Lake / 湖畔\nA-02, 午后 14:00\nB-17, café terrace\n终场 🌙\n"));
