import assert from "node:assert/strict";
import test from "node:test";
import { rows } from "../csv.mjs";
const bytes = s => new TextEncoder().encode(s);
const read = async chunks => Array.fromAsync(rows(chunks));
test("decoding and quoting are independent of where input splits", async () => {
  const b = bytes('猫,"a""b\r\nc",\r\n\n"",🫖,');
  const expected = [["猫",'a"b\r\nc',""],[""],["","🫖",""]];
  for (let i=0;i<=b.length;i++) assert.deepEqual(await read([b.slice(0,i),new Uint8Array(),b.slice(i)]),expected);
  assert.deepEqual(await read(Array.from(b,x=>Uint8Array.of(x))),expected);
  for (const [s,v] of [["",[]],["\r\n",[[""]]],["a,\n",[["a",""]]],['"a"',[["a"]]]]) assert.deepEqual(await read([bytes(s)]),v);
});
test("a consumer may pause before the producer has more input", async () => {
  let allowed=false;
  async function* source() { yield bytes("one\r"); yield bytes("\n"); assert.ok(allowed,"pulled too early"); yield bytes("two"); }
  const iter=rows(source()); assert.deepEqual(await iter.next(),{done:false,value:["one"]}); allowed=true;
  assert.deepEqual(await iter.next(),{done:false,value:["two"]}); assert.equal((await iter.next()).done,true);
});
test("invalid records reject across every split", async () => {
  for (const s of ['a"','"ok" x','"','bad\r','x\ry','"a"\rb']) {
    const b=bytes(s); for(let i=0;i<=b.length;i++) await assert.rejects(read([b.slice(0,i),b.slice(i)]),SyntaxError);
  }
});
