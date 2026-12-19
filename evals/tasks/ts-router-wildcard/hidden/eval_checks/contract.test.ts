import assert from "node:assert/strict";
import test from "node:test";
import { Router } from "../src/router.ts";
test("tail captures and precedence", () => {
  const r = new Router();
  r.add("/u/:user/*file","files");
  r.add("/u/:user/:id","item");
  r.add("/u/me/settings","settings");
  r.add("/*rest","fallback");
  assert.deepEqual(r.match("/u/jo/a/b"),{name:"files",params:{user:"jo",file:"a/b"}});
  assert.deepEqual(r.match("/u/jo"),{name:"files",params:{user:"jo",file:""}});
  assert.deepEqual(r.match("/u/jo/a"),{name:"item",params:{user:"jo",id:"a"}});
  assert.equal(r.match("/u/me/settings")?.name,"settings");
  assert.deepEqual(r.match("/"),{name:"fallback",params:{rest:""}});
  for (const p of ["/a/*","/*x/b","/*x/*y"]) assert.throws(()=>r.add(p,"bad"));
});
