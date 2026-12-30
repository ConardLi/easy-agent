import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
const rows = file => read(file).trim().split('\n').slice(1).map(line => line.split(','));
const speakers = JSON.parse(read('speakers.json'));
const revisions = new Map();
for (const [id, version, state, action, text] of rows('corrections.csv')) {
  if (state !== 'approved' || revisions.get(id)?.version >= Number(version)) continue;
  revisions.set(id, { version: Number(version), action, text });
}
const clips = rows('edits.csv').filter(r => r[1] === 'locked').sort((a, b) => Number(a[0]) - Number(b[0]));
const sources = { A: rows('A.csv'), B: rows('B.csv') };
const counts = new Map(Object.values(sources).flat().map(([id]) => [id, 0]));
const expected = [];
let durationMs = 0;
for (const [, , source, from, to, gap] of clips) {
  durationMs += Number(gap);
  for (const [id, speaker, start, end, original] of sources[source]) {
    const edit = revisions.get(id);
    if (speakers[speaker] !== 'allowed' || edit?.action === 'withdraw') continue;
    const left = Math.max(Number(start), Number(from));
    const right = Math.min(Number(end), Number(to));
    if (right - left < 250) continue;
    const offset = durationMs - Number(from);
    expected.push([left + offset, right + offset, edit?.text ?? original]);
    counts.set(id, counts.get(id) + 1);
  }
  durationMs += Number(to) - Number(from);
}

function ms(stamp) {
  const match = /^(\d{2}):([0-5]\d):([0-5]\d),(\d{3})$/.exec(stamp);
  assert.ok(match, 'Malformed SRT timestamp');
  const [, h, m, s, milli] = match.map(Number);
  return ((h * 60 + m) * 60 + s) * 1000 + milli;
}

const cues = read('episode.srt').replace(/^\n+|\n+$/g, '').split(/\n[ \t]*\n+/);
assert.equal(cues.length, expected.length, 'Number of cues');
for (const [i, cue] of cues.entries()) {
  const lines = cue.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\d+$/);
  assert.equal(Number(lines[0]), i + 1);
  const times = lines[1].trim().split(/\s+-->\s+/);
  assert.equal(times.length, 2);
  assert.deepEqual([...times.map(ms), lines[2]], expected[i], `Cue ${i + 1}`);
}

const handoff = JSON.parse(read('handoff.json'));
assert.deepEqual(Object.keys(handoff).sort(), ['cueCount', 'durationMs', 'omitted', 'repeated']);
assert.equal(handoff.cueCount, cues.length);
assert.equal(handoff.durationMs, durationMs);
const ids = filter => [...counts.keys()].filter(id => filter(counts.get(id))).sort();
assert.deepEqual(handoff.omitted.toSorted(), ids(n => n === 0));
assert.deepEqual(handoff.repeated.toSorted(), ids(n => n > 1));
