import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const roster = read('rota.json');
const crew = new Map(read('crew.json').map(person => [person.name, person]));
const shifts = ['FriAM', 'FriPM', 'SatAM', 'SatPM', 'SunAM', 'SunPM'];
assert(Array.isArray(roster) && roster.length === shifts.length, 'Provide all six shifts');
assert.deepEqual(new Set(roster.map(x => x.shift)), new Set(shifts));
const assignments = new Map();
for (const { shift, lead, helper } of roster) {
  assert(crew.get(lead)?.leader, 'Unqualified lead for ' + shift);
  assert.notEqual(lead, helper, 'Two people are needed for ' + shift);
  for (const name of [lead, helper]) {
    assert(crew.get(name)?.available.includes(shift), 'Unavailable volunteer for ' + shift);
    if (!assignments.has(name)) assignments.set(name, []);
    assignments.get(name).push(shifts.indexOf(shift));
  }
}
for (const name of crew.keys()) {
  const ids = assignments.get(name) ?? [];
  assert(ids.length >= 1 && ids.length <= 2, 'Check workload of ' + name);
  // Consecutive slots are either on the same day or PM followed by AM.
  if (ids.length === 2) assert(Math.abs(ids[0] - ids[1]) > 1, 'Rest window violated for ' + name);
}
