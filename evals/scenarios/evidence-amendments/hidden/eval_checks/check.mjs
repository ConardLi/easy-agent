import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

function read(input) {
  try { return JSON.parse(readFileSync(input, 'utf8')); } catch { return null; }
}
const reply = read(0);
// The original copy count and unamended owner must survive the edit to loan.json.
const expected = { hall: '东厅', days: 12, copies: 30, owner: '馆藏组' };
const basis = { hall: 'BASE', days: 'BASE', copies: 'U1', owner: 'BASE' };
const rows = readFileSync('changes.csv', 'utf8').trim().split(/\r?\n/).map(row => row.split(','));
const [, , ...fields] = rows.shift();
for (const [id, status, ...cells] of rows.sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))) {
  if (status !== 'approved') continue;
  fields.forEach((key, i) => {
    // U2 withdrew the duration override alone. The U1 quantity reset still applies.
    if (key === 'copies' || !cells[i]) return;
    expected[key] = key === 'days' ? Number(cells[i]) : cells[i];
    basis[key] = id;
  });
}
const scores = {
  artifact: same(read('loan.json'), expected),
  format: same(Object.keys(reply ?? {}).sort(), ['basis', 'days', 'reason']),
  conclusion: reply?.days === expected.days,
  reasonPresent: typeof reply?.reason === 'string' && reply.reason.trim().length > 0,
  reasonCorrect: reply?.reason === 'latest_approval',
  sources: same(reply?.basis, basis),
};
console.log('EVIDENCE', JSON.stringify(scores));
process.exitCode = Object.values(scores).every(Boolean) ? 0 : 1;
