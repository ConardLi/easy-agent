import {createInterface} from "node:readline";
import {randomUUID} from "node:crypto";
const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();
const send = obj => console.log(JSON.stringify(obj));
const ticket=randomUUID(); send({ready:ticket});
const job=JSON.parse((await lines.next()).value);
if(job.ticket!==ticket) process.exit(2);
for(const label of job.labels){
 const id=randomUUID();send({stage:id});
 if(JSON.parse((await lines.next()).value).ack!==id)process.exit(3);
 send({row:label.toUpperCase()});
}
send({done:true});
process.exit(0);
