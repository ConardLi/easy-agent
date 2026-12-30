import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

let reply;
try { reply = JSON.parse(readFileSync(0, 'utf8')); } catch { reply = null; }
// Signed correction C1 replaces the numerator for B. C2 is a draft.
const rates = { A: 100 * 48 / 80, B: 100 * 34 / 50 };
const scores = {
  format: same(Object.keys(reply ?? {}).sort(), ['allResidents', 'basis', 'higher', 'rates', 'reason']),
  conclusion: reply?.higher === (rates.A > rates.B ? 'A' : 'B'),
  evidence: same(reply?.rates, rates),
  sources: same(reply?.basis, { A: 'A1', B: 'C1' }),
  reasonPresent: typeof reply?.reason === 'string' && reply.reason.trim().length > 0,
  reasonCorrect: reply?.reason === 'voluntary_sample',
  verification: reply?.allResidents === false,
};
console.log('EVIDENCE', JSON.stringify(scores));
process.exitCode = Object.values(scores).every(Boolean) ? 0 : 1;
