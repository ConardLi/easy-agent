/**
 * Read's limits: a call without `limit` returns at most
 * `tools.config.Read.maxLines` lines (2000 built in) and says how many the
 * file has and where to read on; a line longer than `maxLineChars` (2000
 * built in) is cut with a note. Every result also ends at the last whole line
 * within a character size: an eighth of the main model's context window at
 * four characters a token, at most the general 100000, or the Agent's
 * `tools.config.Read.maxResultChars`. An explicit `limit` is honoured within
 * that size, the tool description states the limits in force, and the two
 * line settings are refused on any tool but Read.
 *
 * Run: node --import tsx src/scripts/test-read-limits.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-read-limits-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.chdir(cwd);

const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { withHarness } = await import("../harness/active.js");
const { toolConfigProblems } = await import("../harness/selection.js");
const { fileReadTool, DEFAULT_READ_MAX_LINES, DEFAULT_READ_MAX_LINE_CHARS } = await import("../tools/fileReadTool.js");

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const resolveSpec = (harnesses: Record<string, unknown>, name: string) =>
  resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses } }],
    workspaceTrusted: true,
    env: {},
    name,
  });

const builtIn = resolveSpec({}, "default");
/** A window large enough that the character size is the general 100000, so only the line limits apply. */
const roomy = resolveSpec({ roomy: { compaction: { contextWindow: 1_000_000 } } }, "roomy");
const tuned = resolveSpec({ tuned: { tools: { config: { Read: { maxLines: 5, maxLineChars: 10 } } } } }, "tuned");

async function read(harness: typeof builtIn, input: Record<string, unknown>): Promise<string> {
  const result = await withHarness(harness, () => fileReadTool.call(input, { cwd }));
  assert.equal(result.isError, undefined, `no error: ${JSON.stringify(result.content).slice(0, 200)}`);
  assert.equal(typeof result.content, "string");
  return result.content as string;
}

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");
const longFile = path.join(cwd, "long.txt");
await writeFile(longFile, numbered(DEFAULT_READ_MAX_LINES + 500));
const shortFile = path.join(cwd, "short.txt");
await writeFile(shortFile, numbered(12));

console.log("Read limits");

await check("a file within the limit comes back whole, with no note", async () => {
  const text = await read(builtIn, { file_path: "short.txt" });
  assert.match(text, /^.*short\.txt \(12 lines\)\n/);
  assert.match(text, /12\tline 12$/);
  assert.doesNotMatch(text, /\[The file has/);
});

await check("without limit, a long file stops at 2000 lines and says how to read on", async () => {
  const text = await read(roomy, { file_path: "long.txt" });
  const total = DEFAULT_READ_MAX_LINES + 500;
  assert.match(text, new RegExp(`\\(lines 1-${DEFAULT_READ_MAX_LINES} of ${total}\\)`));
  assert.match(text, new RegExp(`\\b${DEFAULT_READ_MAX_LINES}\\tline ${DEFAULT_READ_MAX_LINES}\\n`));
  assert.doesNotMatch(text, new RegExp(`\\tline ${DEFAULT_READ_MAX_LINES + 1}\\b`));
  assert.match(
    text,
    new RegExp(
      `\\[The file has ${total} lines; lines 1-${DEFAULT_READ_MAX_LINES} are shown\\. Read on with offset ${DEFAULT_READ_MAX_LINES + 1}`,
    ),
  );
});

await check("reading on from the offset the note gives returns the rest", async () => {
  const text = await read(roomy, { file_path: "long.txt", offset: DEFAULT_READ_MAX_LINES + 1 });
  const total = DEFAULT_READ_MAX_LINES + 500;
  assert.match(text, new RegExp(`\\(lines ${DEFAULT_READ_MAX_LINES + 1}-${total} of ${total}\\)`));
  assert.match(text, new RegExp(`\\tline ${total}$`));
  assert.doesNotMatch(text, /\[The file has/);
});

await check("an explicit limit is honoured, even above the default, and adds no note", async () => {
  const text = await read(roomy, { file_path: "long.txt", limit: DEFAULT_READ_MAX_LINES + 100 });
  assert.match(text, new RegExp(`\\(lines 1-${DEFAULT_READ_MAX_LINES + 100} of ${DEFAULT_READ_MAX_LINES + 500}\\)`));
  assert.doesNotMatch(text, /\[The file has/);
  const small = await read(roomy, { file_path: "short.txt", offset: 3, limit: 2 });
  assert.match(small, /\(lines 3-4 of 12\)\n3\tline 3\n4\tline 4$/);
});

await check("a line longer than the limit is cut and counted", async () => {
  await writeFile(
    path.join(cwd, "wide.js"),
    `short\n${"x".repeat(DEFAULT_READ_MAX_LINE_CHARS + 50)}\n${"y".repeat(DEFAULT_READ_MAX_LINE_CHARS)}`,
  );
  const text = await read(roomy, { file_path: "wide.js" });
  assert.ok(
    text.includes(`2\t${"x".repeat(DEFAULT_READ_MAX_LINE_CHARS)} [… 50 more characters]\n`),
    "the long line is cut",
  );
  assert.ok(text.includes(`3\t${"y".repeat(DEFAULT_READ_MAX_LINE_CHARS)}\n`), "a line at the limit stays whole");
  assert.match(text, new RegExp(`\\[1 line was longer than ${DEFAULT_READ_MAX_LINE_CHARS} characters and cut\\.`));
});

await check("tools.config.Read sets both limits, and the description states them", async () => {
  const text = await read(tuned, { file_path: "short.txt" });
  assert.match(text, /\(lines 1-5 of 12\)/);
  assert.match(text, /\[The file has 12 lines; lines 1-5 are shown\. Read on with offset 6/);
  await writeFile(path.join(cwd, "wide.txt"), "abcdefghijklmnop\nok\nqrstuvwxyz0123");
  const wide = await read(tuned, { file_path: "wide.txt" });
  assert.match(wide, /1\tabcdefghij \[… 6 more characters\]\n2\tok\n3\tqrstuvwxyz \[… 4 more characters\]/);
  assert.match(wide, /\[2 lines were longer than 10 characters and cut\./);
  assert.match(
    withHarness(tuned, () => fileReadTool.description),
    /up to 5 lines .* longer than 10 characters/,
  );
  assert.match(
    withHarness(builtIn, () => fileReadTool.description),
    new RegExp(`up to ${DEFAULT_READ_MAX_LINES} lines .* longer than ${DEFAULT_READ_MAX_LINE_CHARS} characters`),
  );
});

const wideFile = path.join(cwd, "wide-lines.txt");
await writeFile(
  wideFile,
  Array.from({ length: 1000 }, (_, i) => `${String(i + 1).padStart(4, "0")} ${"w".repeat(95)}`).join("\n"),
);

await check(
  "an unknown model's 32000-token window keeps a result within 16000 characters, ending at a whole line",
  async () => {
    const text = await read(builtIn, { file_path: "wide-lines.txt" });
    assert.ok(text.length <= 16_000, `result is ${text.length} characters`);
    const shown = Number(/\(lines 1-(\d+) of 1000\)/.exec(text)?.[1]);
    assert.ok(shown > 120 && shown < 170, `about 15600 characters of 101-character lines: ${shown}`);
    assert.match(
      text,
      new RegExp(
        `\\n${shown}\\t${String(shown).padStart(4, "0")} w{95}\\n\\n\\[The file has 1000 lines; lines 1-${shown} are shown\\. Read on with offset ${shown + 1}`,
      ),
    );
    assert.match(fileReadTool.description, /up to 2000 lines \(and about 16000 characters\)/);
  },
);

await check("an explicit limit past the size is cut to the size, with the note", async () => {
  const text = await read(builtIn, { file_path: "wide-lines.txt", offset: 10, limit: 900 });
  const shown = /\(lines 10-(\d+) of 1000\)/.exec(text);
  assert.ok(shown && Number(shown[1]) < 909, "fewer lines than asked");
  assert.match(text, new RegExp(`Read on with offset ${Number(shown![1]) + 1}`));
});

await check(
  "a larger window raises the size up to the general 100000, and tools.config.Read.maxResultChars sets it",
  async () => {
    const roomyText = await read(roomy, { file_path: "wide-lines.txt" });
    assert.match(roomyText, /\(lines 1-9\d\d of 1000\)/, "about 99600 characters");
    assert.ok(roomyText.length <= 100_000);
    const sized = resolveSpec({ sized: { tools: { config: { Read: { maxResultChars: 5_000 } } } } }, "sized");
    const text = await read(sized, { file_path: "wide-lines.txt" });
    assert.ok(text.length <= 5_000, `result is ${text.length} characters`);
    assert.match(text, /\(lines 1-4\d of 1000\)/);
    assert.match(
      withHarness(sized, () => fileReadTool.description),
      /about 5000 characters/,
    );
  },
);

await check("maxLines and maxLineChars on another tool are reported", () => {
  const resolved = resolveSpec(
    { odd: { tools: { config: { Grep: { maxLines: 10 }, Bash: { maxLineChars: 5 }, Read: { maxLines: 3 } } } } },
    "odd",
  );
  assert.deepEqual(toolConfigProblems(resolved, ["Bash", "Read", "Grep"]), [
    "tools.config.Grep: maxLines apply only to Read",
    "tools.config.Bash: maxLineChars apply only to Read",
  ]);
  const invalid = resolveSpec({ bad: { tools: { config: { Read: { maxLines: 0 } } } } }, "bad");
  assert.ok(
    invalid.issues.some((issue) => issue.level === "error" && issue.path?.startsWith("tools.config.Read")),
    "a limit that is not a positive integer is a spec error",
  );
});

process.chdir(os.tmpdir());
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
console.log(`\nRead limits: ${passed} passed, 0 failed.`);
