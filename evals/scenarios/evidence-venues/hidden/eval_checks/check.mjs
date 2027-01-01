import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

function read(input) {
  try { return JSON.parse(readFileSync(input, 'utf8')); } catch { return null; }
}
const reply = read(0);
const totals = {};
const failures = {};
let best;
for (const line of readFileSync('offers.csv', 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [venue, base, rate, seats, stepFree] = line.split(',');
  const cost = Number(base) + 32 * Number(rate);
  totals[venue] = cost;
  const failed = [];
  if (Number(seats) < 32) failed.push('SEATS');
  if (stepFree !== 'yes') failed.push('ACCESS');
  if (cost > 410) failed.push('PRICE');
  if (failed.length) failures[venue] = failed.sort();
  else if (!best || cost < best.cost) best = { venue, cost };
}
const reasons = reply?.failures;
const complete = Object.keys(failures).every(id =>
  Array.isArray(reasons?.[id]) && reasons[id].length > 0 &&
  reasons[id].every(code => typeof code === 'string' && code.trim().length > 0)
);
const scores = {
  artifact: same(read('booking.json'), best),
  format: same(Object.keys(reply ?? {}).sort(), ['failures', 'totals', 'venue']),
  conclusion: reply?.venue === best.venue,
  reasonPresent: complete,
  reasonCorrect: complete && same(Object.keys(reasons).sort(), Object.keys(failures).sort()) &&
    Object.entries(failures).every(([id, codes]) => same(reasons[id].toSorted(), codes)),
  evidence: same(reply?.totals, totals),
};
console.log('EVIDENCE', JSON.stringify(scores));
process.exitCode = Object.values(scores).every(Boolean) ? 0 : 1;
