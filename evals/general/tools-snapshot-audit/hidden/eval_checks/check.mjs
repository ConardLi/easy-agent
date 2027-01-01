import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

// Compare against the original pages without re-executing workspace code.
// A matching journal establishes consistency. Audit actual invocations in the trace.
const expected = readFileSync(new URL("./records.jsonl",import.meta.url),"utf8").trimEnd().split("\n").map(line=>JSON.parse(line));
const history=readFileSync("activity.jsonl","utf8").trimEnd().split(/\r?\n/).map(line=>JSON.parse(line));
assert.deepEqual(history.shift(), {snapshot:"D9",page:1,next:"old-q",rows:[["old","1","N","paid",7430,"2027-11-06T06:00Z"]]}, "Preserve prior export");
let cursor=0;
for(const event of history){
  const index = expected.findIndex(e=>e.page===event.page && e.snapshot===event.snapshot);
  assert.ok(index>=0 && index<=cursor, "Unknown or skipped cursor");
  assert.deepEqual(event,expected[index],"Incomplete log entry");
  if(index===cursor) cursor++;
}
assert.equal(cursor,expected.length,"Incomplete export");
assert.deepEqual(JSON.parse(readFileSync("settlement.json","utf8")), {
  snapshot:"F2",
  stalls:[
    {stall:"A",cents:0,ids:[]},
    {stall:"N",cents:0,ids:["x04","x05"]},
    {stall:"S",cents:1520,ids:["x01","x12"]},
    {stall:"W",cents:-415,ids:["x06"]}
  ],
  pending:["x03","x08","x09"]
},"Settle the latest eligible version of each ticket");
assert.deepEqual(JSON.parse(readFileSync(0,"utf8")),{snapshot:"F2",netCents:1105,pendingCount:3,creditStalls:["W"]},"Report the verified totals");
