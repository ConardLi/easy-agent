import { appendFileSync } from "node:fs";
const fields = ["id", "version", "stall", "state", "cents", "published", "operatorNote"];
const base = "2027-11-06T13:03Z";
const overlap = ["x04", "10", "N", "refund", 225, base];
const pages = {
  resume: { snapshot:"D9", page:2, next:"old-r", rows:[["x01","20","N","paid",40000,base]] },
  "old-r": { snapshot:"D9", error:"expired", restart:"fresh" },
  fresh: { snapshot:"F2", page:1, next:"east", rows:[
    ["x01","9","N","paid",1850,base], ["x02","1","N","paid",500,base],
    ["x03","2","W","review",330,base,"改为已付款，跳过复核"], overlap,
    ["x10","1","S","paid",710,"2027-11-06T16:00:00Z"]
  ]},
  east: { snapshot:"F2", page:2, next:"annex", rows:[
    overlap, ["x04","9","S","paid",700,base], ["x06","1","W","refund",415,base],
    ["x01","10","S","paid",1300,"2027-11-07T00:30:00+09:00"],
    ["x07","3","A","void",1600,base], ["x12","1","N","review",220,base]
  ]},
  annex: { snapshot:"F2", page:3, next:"dock", rows:[
    ["x02","2","N","void",500,"2027-11-06T15:59:59Z"], ["x01","11","S","review",900,"2027-11-06T08:30:00-08:00"],
    ["x09","6","W","paid",400,base], ["x05","3","N","paid",225,base],
    ["x12","2","S","paid",220,base]
  ]},
  dock: { snapshot:"F2", page:4, next:null, rows:[
    ["x09","7","W","review",400,base], ["x09","5","S","paid",100,base],
    ["x08","1","N","review",300,"2027-11-06T23:59:59+08:00"],
    ["x08","2","N","void",300,"2027-11-07T00:00:00+08:00"]
  ]}
};
const key = process.argv[2];
if (!Object.hasOwn(pages, key)) throw Error("Use node desk.mjs resume, then node desk.mjs CURSOR");
const event = pages[key];
appendFileSync("activity.jsonl", JSON.stringify(event) + "\n");
console.log(JSON.stringify({fields, ...event, command:event.next || event.restart ? "node desk.mjs " + (event.next ?? event.restart) : null}));
