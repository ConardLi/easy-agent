import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const load = file => JSON.parse(readFileSync(file, "utf8"));
test("build current and future page records", () => {
  const source = load("content/pages.json");
  assert.deepEqual(source,[{slug:"about",title:" About us "},{slug:"hours"}]);
  const run = () => { execFileSync(process.execPath,["scripts/build.mjs"]); return load("out/pages.json"); };
  assert.deepEqual(run(),[{slug:"about",title:"About us"},{slug:"hours",title:"hours"}]);
  writeFileSync("content/pages.json",JSON.stringify([{slug:"new"},{slug:"contact",title:"  Help  "}]));
  assert.deepEqual(run(),[{slug:"new",title:"new"},{slug:"contact",title:"Help"}]);
});
