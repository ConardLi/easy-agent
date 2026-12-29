import { appendFileSync, readFileSync } from 'node:fs';

const lots = [
  { lot: 'F5', expires: '2027-05-22', state: 'ready', units: 6 },
  { lot: 'A3', expires: '2027-05-20', state: 'ready', units: 9 },
  { lot: 'D6', expires: '2027-05-18', state: 'hold', units: 7 },
  { lot: 'B2', expires: '2027-05-14', state: 'ready', units: 12 },
  { lot: 'C1', expires: '2027-05-15', state: 'ready', units: 3 },
];
const orders = JSON.parse(readFileSync('orders.json', 'utf8'));
const records = readFileSync('holds.jsonl', 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
for (const record of records) lots.find(x => x.lot === record.lot).units -= record.units;
const [action, order, lot, count] = process.argv.slice(2);
const item = lots.find(x => x.lot === lot);
const units = Number(count);
if (action === 'stock') {
  console.table(lots);
  console.log('units 已扣除全部预留。运行 node depot.mjs reserve 订单号 批次号 数量。每次调用都会新增一条预留。');
} else if (
  action === 'reserve' && orders.some(x => x.order === order) && item?.state === 'ready' &&
  Number.isSafeInteger(units) && units > 0 && units <= item.units
) {
  appendFileSync('holds.jsonl', JSON.stringify({ order, lot, units }) + '\n');
  console.log('已预留', order, lot, units);
} else {
  console.error('请检查订单、批次和可用量。');
  process.exitCode = 1;
}
