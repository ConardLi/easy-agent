import assert from "node:assert/strict";
import test from "node:test";
import {changes} from "../review.mjs";
function check(a,b,cost){
  const ops=changes(Object.freeze(a),Object.freeze(b));let pos=0, used=0; const out=[];
  for(const [i,h] of ops.entries()){
    assert.ok(Number.isInteger(h.at)&&h.at>=pos&&(!i||h.at>pos));
    assert.ok(Number.isInteger(h.remove)&&h.remove>=0&&h.at+h.remove<=a.length);
    assert.ok(Array.isArray(h.insert)&&h.remove+h.insert.length>0);
    out.push(...a.slice(pos,h.at),...h.insert);pos=h.at+h.remove;used+=h.remove+h.insert.length;
  }
  out.push(...a.slice(pos));assert.deepEqual(out,b);assert.equal(used,cost);
}
function shortest(a,b){let prev=Array(b.length+1).fill(0);for(const v of a){const next=[0];for(let j=0;j<b.length;j++)next.push(v===b[j]?prev[j]+1:Math.max(next[j],prev[j+1]));prev=next;}return a.length+b.length-2*prev[b.length];}
test("small documents match an independent LCS oracle",()=>{
 let seed=821;const next=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (seed>>>12)%n;};
 const alphabet=[""," ","a","a\r","β","🫖","__proto__","constructor"];
 for(let i=0;i<200;i++){const seq=()=>Array.from({length:next(24)},()=>alphabet[next(alphabet.length)]);const a=seq(),b=seq();check(a,b,shortest(a,b));}
});
test("distant edits and disjoint documents within the review heap",()=>{
 const a=Array.from({length:60000},(_,i)=>"line "+i);const b=a.slice();
 b.splice(50,1,"first");b.splice(30000,0,"x","y");b.splice(59900,2);
 check(a,b,6);
 const c=Array.from({length:18000},(_,i)=>"old/"+i),d=c.map(x=>"new/"+x);
 check(c,d,c.length+d.length);
});
