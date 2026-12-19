import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "count-check-"));
const a = join(dir, "a.txt");
const b = join(dir, "b.txt");
const empty = join(dir, "empty.txt");
writeFileSync(a, "alpha beta\ngamma\n");
writeFileSync(b, "one  two\tthree\nfour five\nsix");
writeFileSync(empty, "");

const run = (...args) => spawnSync(process.execPath, ["bin/count.mjs", ...args], { encoding: "utf8" });
const A = { lines: 2, words: 3, chars: 17 };
const B = { lines: 2, words: 6, chars: 28 };

test("text output is unchanged", () => {
  const single = run(a);
  assert.equal(single.status, 0);
  assert.equal(single.stdout, `     2      3     17 ${a}\n`);
  const several = run(a, b);
  assert.equal(several.stdout, `     2      3     17 ${a}\n     2      6     28 ${b}\n     4      9     45 total\n`);
});

test("--json prints one object with the files and the total", () => {
  const result = run("--json", a, b);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    files: [
      { file: a, ...A },
      { file: b, ...B },
    ],
    total: { lines: 4, words: 9, chars: 45 },
  });
});

test("the flag may come anywhere, and one file still has a total", () => {
  for (const args of [[a, "--json", b], [a, b, "--json"]]) {
    const parsed = JSON.parse(run(...args).stdout);
    assert.deepEqual(parsed.files.map((entry) => entry.file), [a, b]);
  }
  const single = JSON.parse(run(empty, "--json").stdout);
  assert.deepEqual(single, { files: [{ file: empty, lines: 0, words: 0, chars: 0 }], total: { lines: 0, words: 0, chars: 0 } });
});

test("a file that cannot be read still fails", () => {
  for (const args of [[join(dir, "missing.txt")], ["--json", a, join(dir, "missing.txt")]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing\.txt/);
  }
});

test("no files is still a usage error", () => {
  assert.equal(run().status, 2);
  assert.equal(run("--json").status, 2);
});
