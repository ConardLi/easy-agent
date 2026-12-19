import assert from "node:assert/strict";
import test from "node:test";
import { render } from "../src/render.mjs";
test("branches and nesting", () => {
  const tpl = "{{#unless off}}Hi {{name}}{{#if vip}}!{{else}}.{{/if}}{{else}}{{#unless paid}}pay{{/unless}}{{/unless}}";
  assert.equal(render(tpl,{name:"Jo",vip:1}),"Hi Jo!");
  assert.equal(render(tpl,{off:0,name:"Li"}),"Hi Li.");
  assert.equal(render(tpl,{off:true}),"pay");
  assert.equal(render(tpl,{off:true,paid:true}),"");
  for (const bad of ["{{#unless x}}","{{#unless x}}{{/if}}","{{#if x}}{{/unless}}","{{/unless}}"]) assert.throws(()=>render(bad,{}));
});
