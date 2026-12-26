import assert from "node:assert/strict";
import test from "node:test";
import {applyBatch as apply} from "../editor.ts";
test("coordinates, both biases, immutable inputs and stable insertion order",()=>{
 const edits=[{from:5,to:5,text:"B"},{from:1,to:3,text:"🫖!"},{from:5,to:5,text:"A"},{from:7,to:8,text:""}];
 const anchors=[8,7,6,5,4,3,2,1,0].flatMap(pos=>[{pos,bias:"left" as const},{pos,bias:"right" as const}]);
 const original=structuredClone([edits,anchors]);
 assert.deepEqual(apply("a😀bcdef",edits,anchors),{text:"a🫖!bcBAde",positions:[10,10,10,10,9,9,6,8,5,5,1,4,1,4,1,4,0,0]});
 assert.deepEqual([edits,anchors],original);
});
test("malformed ranges and adjacent groups",()=>{
 const s="abcde", er=(a:number,b:number)=>({from:a,to:b,text:"X"});
 for(const e of [[er(-1,0)],[er(3,2)],[er(1.5,2)],[er(0,6)],[er(0,3),er(2,4)],[er(2,2),er(0,2)],[er(1,2),er(2,3)]]) assert.throws(()=>apply(s,e,[]),RangeError);
 for(const pos of [NaN,6,-1,1.5]) assert.throws(()=>apply(s,[],[{pos,bias:"right"}]),RangeError);
 assert.deepEqual(apply("",[{from:0,to:0,text:"Z"}],[{pos:0,bias:"right"}]),{text:"Z",positions:[1]});
});
test("many shuffled edits and anchors",()=>{
 const n=30000;const edits=Array.from({length:n},(_,i)=>({from:2*i,to:2*i,text:"xy"})).reverse();
 const anchors=edits.map(e=>({pos:e.from,bias:"right" as const}));
 const result=apply("ab".repeat(n),edits,anchors);
 assert.deepEqual(result.positions,anchors.map(a=>a.pos*2+2));assert.equal(result.text,"xyab".repeat(n));
});
