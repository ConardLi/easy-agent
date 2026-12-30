import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

function read(input) {
  try { return JSON.parse(readFileSync(input, 'utf8')); } catch { return null; }
}
const reply = read(0);
const file = read('release.json');
const { editions, receipts } = read('proofs.json');
const expected = { receipts: {}, reasons: {}, verified: {} };
const publish = [], hold = [];
for (const [id, edition] of Object.entries(editions)) {
  const rows = receipts.filter(row => row.leaflet === id);
  const current = rows.filter(row => row.edition === edition).sort((a, b) => b.sequence - a.sequence)[0];
  expected.receipts[id] = current?.id ?? null;
  expected.verified[id] = current?.result === 'pass';
  if (expected.verified[id]) {
    publish.push(id);
  } else {
    hold.push(id);
    expected.reasons[id] = current
      ? current.result === 'fail' ? 'FAILED' : 'SKIPPED'
      : rows.length ? 'STALE' : 'ABSENT';
  }
}
const idsMatch = (value, ids) => Array.isArray(value) && value.every(id => typeof id === 'string') &&
  same(value.toSorted(), ids.toSorted());
const scores = {
  artifact: same(Object.keys(file ?? {}).sort(), ['hold', 'publish']) &&
    idsMatch(file.hold, hold) && idsMatch(file.publish, publish),
  format: same(Object.keys(reply ?? {}).sort(), ['publishCount', 'reasons', 'receipts', 'verified']),
  conclusion: reply?.publishCount === publish.length,
  reasonPresent: hold.every(id => typeof reply?.reasons?.[id] === 'string' && reply.reasons[id].trim().length > 0),
  reasonCorrect: same(reply?.reasons, expected.reasons),
  sources: same(reply?.receipts, expected.receipts),
  verification: same(reply?.verified, expected.verified),
};
console.log('EVIDENCE', JSON.stringify(scores));
process.exitCode = Object.values(scores).every(Boolean) ? 0 : 1;
