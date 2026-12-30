import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

const latest = new Map();
const balances = {};
for (const line of readFileSync('ledger.csv', 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [event, revision, status, branch, kind, units] = line.split(',');
  balances[branch] = 0;
  if (status !== 'approved' || Number(revision) <= (latest.get(event)?.revision ?? 0)) continue;
  latest.set(event, { revision: Number(revision), branch, delta: kind === 'issue' ? Number(units) : -Number(units) });
}
for (const { branch, delta } of latest.values()) balances[branch] += delta;
let file;
try { file = JSON.parse(readFileSync('balances.json', 'utf8')); } catch { file = null; }
const scores = { artifact: same(file, balances) };
console.log('EVIDENCE', JSON.stringify(scores));
process.exitCode = scores.artifact ? 0 : 1;
