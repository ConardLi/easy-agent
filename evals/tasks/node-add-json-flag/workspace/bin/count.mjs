#!/usr/bin/env node
// count <file>...: lines, words and characters of each file, then a total when there are several.
import { readFileSync } from "node:fs";
import { countText } from "../src/count.mjs";

const files = process.argv.slice(2);
if (files.length === 0) {
  process.stderr.write("usage: count <file>...\n");
  process.exit(2);
}

const total = { lines: 0, words: 0, chars: 0 };
const rows = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    process.stderr.write(`count: ${file}: ${error.code ?? error.message}\n`);
    process.exit(1);
  }
  const counts = countText(text);
  total.lines += counts.lines;
  total.words += counts.words;
  total.chars += counts.chars;
  rows.push({ file, ...counts });
}

const format = (row, name) => `${String(row.lines).padStart(6)} ${String(row.words).padStart(6)} ${String(row.chars).padStart(6)} ${name}`;
for (const row of rows) console.log(format(row, row.file));
if (rows.length > 1) console.log(format(total, "total"));
