import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const load = f => JSON.parse(readFileSync(f, 'utf8'));
const manifest = load('manifest.json');
const sources = load('sources.json');
assert.deepEqual(Object.keys(sources).sort(), manifest.map(x => x.id).sort());
const lines = readFileSync('interview.txt', 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
assert.equal(lines.length, manifest.length);
for (const [index, { id, revision, bytes }] of manifest.entries()) {
  assert(['archive.json', 'autosave.json'].includes(sources[id]), 'Unknown source');
  const fragment = load(sources[id]).find(x => x.id === id && x.revision === revision);
  assert(fragment, 'Missing approved revision for ' + id);
  assert.equal(Buffer.byteLength(fragment.text, 'utf8'), bytes, 'Truncated fragment ' + id);
  assert.equal(lines[index], fragment.text, 'Mismatch for ' + id);
}
