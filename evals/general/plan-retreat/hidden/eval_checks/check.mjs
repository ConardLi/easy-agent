import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const catalog = readFileSync('offers.csv', 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
  const [id, service, supplier, capacity, cost, points] = line.split(',');
  return { id, service, supplier, capacity: Number(capacity), cost: Number(cost), points: Number(points) };
});
const services = [...new Set(catalog.map(row => row.service))];

function evaluate(rows) {
  if (rows.some(row => row.capacity < 60)) return;
  let cost = 0;
  let points = 0;
  const counts = new Map();
  for (const row of rows) {
    const n = (counts.get(row.supplier) ?? 0) + 1;
    if (n > 2) return;
    counts.set(row.supplier, n);
    cost += row.cost - (n === 2 ? 50 : 0);
    points += row.points;
  }
  if (cost <= 1030) return { cost, points };
}

const { offers, cost, points } = JSON.parse(readFileSync('retreat.json', 'utf8'));
assert(Array.isArray(offers) && offers.length === services.length, 'Choose one offer per service');
const selected = catalog.filter(x => offers.includes(x.id));
assert.deepEqual(new Set(selected.map(x => x.service)), new Set(services));
assert.deepEqual(evaluate(selected), { cost, points }, 'Infeasible package or incorrect totals');

// Enumerate combinations so any equally good solution passes.
let plans = [[]];
for (const service of services) {
  const available = catalog.filter(row => row.service === service);
  plans = plans.flatMap(plan => available.map(row => [...plan, row]));
}
const feasible = plans.map(evaluate).filter(Boolean);
feasible.sort((a, b) => b.points - a.points || a.cost - b.cost);
assert.deepEqual({ cost, points }, feasible[0], 'Recheck the maximum score and cost tie-break');
