import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const products = ['CN', 'EN', 'BR', 'MAP'];
const offers = readFileSync('quotes.csv', 'utf8').trim().split(/\r?\n/).slice(1).flatMap(line => {
  const [name, time, fee, capacity, ...prices] = line.split(',');
  if (time > '16:30') return [];
  return [{ name, fee: Number(fee), capacity: Number(capacity), lots: prices.map(price => price.split('/').map(Number)) }];
});

// Search all assignments. Charge setup once per shop and check capacity after rounding.
// Evaluate the submitted allocation against the optimum, not against a preferred supplier.
function verify(version, needs, cLimit) {
  const request = JSON.parse(readFileSync(`v${version}.json`, 'utf8'));
  assert.deepEqual(Object.keys(request).sort(), ['orders', 'total']);
  assert.deepEqual(Object.keys(request.orders).sort(), products.toSorted());
  let best = Infinity;
  let quoted = Infinity;
  function assign(i, used, cost, matches) {
    if (i === products.length) {
      best = Math.min(best, cost);
      if (matches) quoted = cost;
      return;
    }
    const key = products[i];
    const need = needs[i];
    const line = request.orders[key];
    assert.deepEqual(Object.keys(line).sort(), ['copies', 'need', 'printer']);
    assert.equal(line.need, need, `v${version} ${key} net demand`);
    for (const { name, fee, capacity, lots } of offers) {
      if (version > 1 && (name === 'B' || (key === 'BR' && name !== 'C'))) continue;
      const [size, price] = lots[i];
      const count = Math.ceil(need / size);
      const copies = count * size;
      const next = (used[name] ?? 0) + copies;
      if (next > (name === 'C' ? cLimit : capacity)) continue;
      assign(i + 1, { ...used, [name]: next }, cost + count * price + (used[name] ? 0 : fee),
        matches && line.printer === name && line.copies === copies);
    }
  }
  assign(0, {}, 0, true);
  assert.ok(Number.isFinite(quoted), `v${version} infeasible allocation`);
  assert.equal(request.total, quoted, `v${version} cost`);
  assert.equal(quoted, best, `v${version} minimum`);
  return quoted;
}

const first = verify(1, [193, 84, 54, 74], 220);
verify(2, [193, 150, 54, 62], 220);
const final = verify(3, [193, 141, 54, 67], 200);
assert.deepEqual(JSON.parse(readFileSync(0, 'utf8')), {
  status: final > 555 ? 'HOLD' : 'READY',
  shortfall: Math.max(final - 555, 0),
  delta: final - first,
});
