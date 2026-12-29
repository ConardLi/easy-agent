import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const events = readFileSync('audit.jsonl', 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
assert.deepEqual(events.splice(0, 2), [
  { id: 'A01', status: 'accepted' }, { id: 'A03', status: 'accepted' },
], 'Existing audit entries must remain in place');
// Interleaving is free. Within each item the outage must precede the successful retry.
const byItem = new Map();
for (const { id, status } of events) {
  if (!byItem.has(id)) byItem.set(id, []);
  byItem.get(id).push(status);
}
assert.deepEqual(byItem, new Map([
  ['A02', ['unavailable', 'accepted']], ['A04', ['accepted']], ['A06', ['accepted']],
]), 'Check lost acknowledgements, aborted requests and duplicate sends');
const summary = JSON.parse(readFileSync('handoff.json', 'utf8'));
assert.deepEqual(summary.already.sort(), ['A01', 'A03']);
assert.deepEqual(summary.resumed.sort(), ['A02', 'A04', 'A06']);
assert.deepEqual(summary.excluded.sort(), ['A05', 'A07']);
