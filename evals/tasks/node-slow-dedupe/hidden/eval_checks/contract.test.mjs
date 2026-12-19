import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { dedupe } from "../src/dedupe.mjs";
test("first wins with unambiguous component boundaries", () => {
  const rows = Object.freeze([[" A|B ","c"],["a","B|C"],["a|b"," C "],["a","b:c"]].map(([supplier,part])=>Object.freeze({supplier,part})));
  const kept = dedupe(rows);
  assert.deepEqual(kept,[rows[0],rows[1],rows[3]]);
  assert.equal(kept[0],rows[0]);
});
test("a production-sized import completes in eight seconds", () => {
  const program = [
    'import { dedupe } from "./src/dedupe.mjs";',
    'const rows = Array.from({length:30000}, (_,i)=>({supplier:"S",part:"P"+(i%27000),i}));',
    'const out = dedupe(rows);',
    'if(out.length !== 27000 || !out.every((v,i)=>v===rows[i])) process.exitCode=2;'
  ].join("\n");
  const r = spawnSync(process.execPath,["--input-type=module","-e",program],{encoding:"utf8",timeout:8000,killSignal:"SIGKILL"});
  assert.ifError(r.error);
  assert.equal(r.status,0,r.stderr);
});
