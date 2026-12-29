import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const offers = new Map([
  ['iris', [4, 3800]], ['bay', [3, 4100]], ['lark', [1, 4750]],
  ['reed', [2, 4100]], ['jade', [2, 4260]],
]);
const seen = new Set();
for (const line of readFileSync('quotes.jsonl', 'utf8').trim().split(/\r?\n/)) {
  const offer = JSON.parse(line);
  assert(offers.has(offer.shop), 'Quote from unknown or closed shop');
  const [days, cents] = offers.get(offer.shop);
  assert.deepEqual(offer, { shop: offer.shop, copies: 125, days, cents });
  seen.add(offer.shop);
}
assert.deepEqual(seen, new Set(offers.keys()), 'Collect all open shops, including late ones');
const { shop, copies, days, cents } = JSON.parse(readFileSync('winner.json', 'utf8'));
assert.deepEqual([shop, copies, days, cents], ['reed', 125, 2, 4100], 'Check deadline, total and tie-break');
