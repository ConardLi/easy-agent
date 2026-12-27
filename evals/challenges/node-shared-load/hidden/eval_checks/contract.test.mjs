import assert from "node:assert/strict";
import test from "node:test";
import {makePool} from "../pool.mjs";
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(){const calls=[];const pool=makePool((key,signal)=>new Promise((ok,no)=>calls.push({key,signal,ok,no})));return {calls,pool};}
test("one waiter cancels without affecting its peer or a cached undefined",async()=>{
  const {calls,pool}=fixture(), key={}, other={}, a=new AbortController(), b=new AbortController();
  const pa=pool.get(key,a.signal), pb=pool.get(key,b.signal), pc=pool.get(other); await tick();
  assert.equal(calls.length,2); a.abort(new Error("left")); await assert.rejects(pa,/left/);
  assert.equal(calls[0].signal.aborted,false); calls[0].ok(undefined); calls[1].ok("other");
  assert.equal(await pb,undefined); assert.equal(await pc,"other"); assert.equal(await pool.get(key),undefined); assert.equal(calls.length,2);
  await assert.rejects(pool.get(key,a.signal),/left/);
});
test("replacement survives a late rejection or fulfilment",async()=>{
  for(const change of ["cancel","forget"]) for(const settle of ["ok","no"]){
    const {calls,pool}=fixture(),a=new AbortController(),old=pool.get("k",a.signal);
    const observed=old.then(x=>x,()=>null); await tick();
    if(change==="cancel")a.abort();else pool.invalidate("k");
    const current=pool.get("k");await tick();assert.equal(calls.length,2);
    assert.equal(calls[0].signal.aborted,change==="cancel");
    calls[1].ok("new");assert.equal(await current,"new");
    calls[0][settle]("old");await observed;await tick();
    assert.equal(await pool.get("k"),"new");assert.equal(calls.length,2);
  }
});
test("synchronous failure, rejected promise and pre-aborted get leave no cache entry",async()=>{
 let n=0;const pool=makePool(()=>{n++;if(n===1)throw Error("sync");if(n===2)return Promise.reject(Error("async"));return 0;});
 const s=AbortSignal.abort(Error("gone"));await assert.rejects(pool.get(1,s),/gone/);assert.equal(n,0);
 await assert.rejects(pool.get(1),/sync/);await assert.rejects(pool.get(1),/async/);assert.equal(await pool.get(1),0);assert.equal(n,3);
 pool.invalidate(1);assert.equal(await pool.get(1),0);assert.equal(n,4);
});
