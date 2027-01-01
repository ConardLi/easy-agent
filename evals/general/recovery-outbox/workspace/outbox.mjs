import { readFileSync, appendFileSync } from 'node:fs';

const batch = JSON.parse(readFileSync('batch.json', 'utf8'));
const log = readFileSync('audit.jsonl', 'utf8').trim().split(/\r?\n/).map(s => JSON.parse(s));
const [action, id] = process.argv.slice(2);
if (action === 'status') {
  console.table(batch.map(({ id }) => ({
    id, accepted: log.filter(x => x.id === id && x.status === 'accepted').length,
  })));
  console.log('运行 node outbox.mjs send ID。接收端不会自动去重。退出码 75 表示回执超时，请先核实是否已经接收。');
} else if (action === 'send' && batch.some(x => x.id === id)) {
  const first = !log.some(x => x.id === id);
  const status = first && id === 'A02' ? 'unavailable' : 'accepted';
  appendFileSync('audit.jsonl', JSON.stringify({ id, status }) + '\n');
  if (first && ['A02', 'A04'].includes(id)) {
    console.error('等待接收回执超时。');
    process.exitCode = 75;
  } else console.log('已接收', id);
} else {
  console.error('请运行 node outbox.mjs status 查询用法。');
  process.exitCode = 1;
}
