import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = file => readFileSync(file, "utf8");
function csv(file) {
  const [heading, ...rows] = read(file).trimEnd().split(/\r?\n/);
  const keys = heading.split(",");
  return rows.map(row => Object.fromEntries(row.split(",").map((value, i) => [keys[i], value])));
}
const people = csv("crew.csv");
const staff = new Map(people.map(p => [p.staff, p]));
const leave = csv("leave.csv");
const rota = csv("rota.csv");
const sites = ["N", "S", "W"];
const plan = JSON.parse(read("dispatch.json"));
const report = JSON.parse(read(0));

const keys = rota.flatMap(row => sites.map(site => row.block + site));
assert.deepEqual(Object.keys(plan).sort(), keys.sort(), "Supply every post once");

// Validate the delivered schedule in absolute time. Derive the handover
// directly from the published roster, regardless of which optimum was chosen.
const lastEnd = new Map();
const notify = {};
let changes = 0;
let cost = 0;
const hour = 3600000;
for (const row of rota) {
  const start = Date.parse(row.start + "Z");
  let hasLead = false;
  for (const site of sites) {
    const post = row.block + site;
    const id = plan[post];
    const person = staff.get(id);
    assert.ok(person?.qualified.includes(site), "Unqualified " + post);
    assert.ok(!leave.some(l => l.staff === id && +l.firstBlock <= +row.block && +row.block <= +l.lastBlock), "Absent " + post);
    assert.ok(!lastEnd.has(id) || start - lastEnd.get(id) >= 16 * hour, "Insufficient rest or double booking " + post);
    lastEnd.set(id, start + 8 * hour);
    hasLead ||= person.lead === "1";
    const old = row[site];
    if (id === old) continue;
    assert.ok(!row.locked.includes(site), "Frozen " + post);
    changes++;
    cost += +person[site];
    (notify[old] ??= { drop: [], take: [] }).drop.push(post);
    (notify[id] ??= { drop: [], take: [] }).take.push(post);
  }
  assert.ok(hasLead, "No lead in block " + row.block);
}
for (const [id, entry] of Object.entries(notify)) {
  if (entry.take.length) cost += +staff.get(id).activation;
  for (const field of ["drop", "take"]) {
    entry[field].sort();
    assert.ok(Array.isArray(report.notify[id]?.[field]), "Missing handover for " + id);
    report.notify[id][field].sort();
  }
}
assert.deepEqual(report, { changes, cost, notify }, "Reconcile charges and both sides of each changed post");

// Prove the lexicographic optimum independently. Enumerate legal crews per block,
// then combine them with two blocks of rest history and a one-time fee bitset.
// Start at the sum of local minima, increasing the edit budget until feasible.
const bit = i => 1 << i;
const rows = rota.map(row => {
  const block = +row.block;
  const available = people.map((_, i) => i).filter(i =>
    !leave.some(l => l.staff === people[i].staff && block >= +l.firstBlock && block <= +l.lastBlock));
  const options = sites.map(site => available.filter(i =>
    people[i].qualified.includes(site) && (!row.locked.includes(site) || people[i].staff === row[site])));
  const choices = [];
  for (const n of options[0]) for (const s of options[1]) for (const w of options[2]) {
    const team = [n, s, w];
    if (new Set(team).size !== 3 || !team.some(i => +people[i].lead)) continue;
    const incoming = team.filter((i, j) => people[i].staff !== row[sites[j]]);
    const fare = team.reduce((sum, i, j) => sum + (incoming.includes(i) ? +people[i][sites[j]] : 0), 0);
    choices.push({ mask: bit(n) | bit(s) | bit(w), incoming, fare });
  }
  return choices.sort((a, b) => a.incoming.length - b.incoming.length);
});
const lower = [0];
for (const options of [...rows].reverse()) lower.unshift(lower[0] + options[0].incoming.length);

let best = Infinity;
function visit(index, prev, earlier, paid, remaining, price) {
  if (price >= best) return;
  if (index === rows.length) {
    best = price;
    return;
  }
  for (const { mask, incoming, fare } of rows[index]) {
    const left = remaining - incoming.length;
    if (left < lower[index + 1]) break;
    if (mask & (prev | earlier)) continue;
    let next = paid;
    let extra = fare;
    for (const i of incoming) {
      if (!(paid & bit(i))) extra += +people[i].activation;
      next |= bit(i);
    }
    visit(index + 1, mask, prev, next, left, price + extra);
  }
}
for (let budget = lower[0]; budget <= keys.length; budget++) {
  visit(0, 0, 0, 0, budget, 0);
  if (best < Infinity) {
    assert.equal(changes, budget, "Avoidable reassignments");
    assert.equal(cost, best, "Less expensive repair exists at the same disruption level");
    break;
  }
}
assert.ok(Number.isFinite(best), "The fixture must have a feasible repair");
