import { appendFileSync, readFileSync } from 'node:fs';
const queue = new Map(readFileSync('queue.csv', 'utf8').trim().split('\n').slice(1).map(line => {
  const [id,status,count] = line.split(',');
  return [id,{status,seats:+count}];
}));
const ledger = readFileSync('ledger.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s));
const seated = ledger.filter(e=>e.state==='accepted').map(e=>e.id);
const remaining = 6 - seated.reduce((n,id)=>n+queue.get(id).seats,0);
const [cmd,id] = process.argv.slice(2);
if (cmd === 'status') {
  console.log(JSON.stringify({seated,remaining}));
} else if (cmd === 'board' && queue.has(id)) {
  const rider = queue.get(id);
  const rejected = rider.status !== 'eligible' || rider.seats > remaining || seated.includes(id);
  const first = !ledger.some(e=>e.id===id);
  const state = rejected ? 'rejected' : id==='L4' && first ? 'unavailable' : 'accepted';
  appendFileSync('ledger.jsonl',JSON.stringify({id,state})+'\n');
  if (first && ['L2','L4'].includes(id)) {
    console.error('Status unknown, query status before retrying');
    process.exitCode=1;
  } else console.log(state);
} else throw Error('Use status or board ID');
