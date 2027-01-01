import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const rows = readFileSync('holds.jsonl', 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
assert.deepEqual(rows.shift(), { order: 'W08', lot: 'A3', units: 4 }, 'Existing hold must survive');
// Adjacent partial reservations are equivalent to one reservation.
const actual = [];
for (const { order, lot, units } of rows) {
  assert(Number.isSafeInteger(units) && units > 0, 'Invalid reservation quantity');
  const prev = actual.at(-1);
  if (prev && prev[0] === order && prev[1] === lot) prev[2] += units;
  else actual.push([order, lot, units]);
}
assert.deepEqual(actual, [
  ['W14', 'C1', 3], ['W14', 'A3', 4], ['W19', 'A3', 1], ['W19', 'F5', 5],
], 'Check order, available stock and inclusive expiry dates');
