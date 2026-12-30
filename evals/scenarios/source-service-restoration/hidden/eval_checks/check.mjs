import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const answer = JSON.parse(readFileSync(0, 'utf8'));
assert.deepEqual(Object.keys(answer).sort(), ['accounts', 'cause', 'minutes', 'notices', 'stillDown', 'unmatched']);
function ids(field, expected) {
  assert.ok(Array.isArray(answer[field]), field);
  assert.deepEqual(answer[field].toSorted(), expected, field);
}

// A2 and C1 overlap. E1 is recorded in UTC-04. F2 withdraws F at the cutoff.
ids('notices', ['A2', 'B1', 'C1', 'D2', 'E1']);
// UTC offsets from 15:45. E covers [0,23) + [44,46), W covers [12,27) + [44,60).
assert.deepEqual(answer.minutes, { E: 25, W: 31, either: 43, both: 13 });
ids('accounts', ['U08', 'U33', 'U51', 'U70']);
ids('unmatched', ['T05', 'T16']);
ids('stillDown', ['W']);
assert.equal(answer.cause, null, 'No signed cause at the cutoff');
