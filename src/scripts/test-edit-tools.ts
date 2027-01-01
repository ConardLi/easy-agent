/**
 * Edit, MultiEdit, and Write keep a file's format and change only files the
 * session has read.
 *
 * - Encoding: CRLF, byte-order-marked UTF-8, and UTF-16LE files keep every
 *   byte outside the replaced text; Read shows their lines without `\r` or
 *   the mark; a file that is not valid text is refused instead of rewritten.
 * - Matching: exact (in the file's line breaks), then quotes, then trailing
 *   whitespace, then a uniform indentation shift, each reported; a non-exact
 *   match must be unique; no match shows the closest lines and several
 *   matches give their lines.
 * - Reads: with a ledger, changing an unread file or one changed since its
 *   Read fails, a tool's own writes count as reads, new and initially empty
 *   files need none, `tools.readBeforeEdit: false` turns the check off, and a session's
 *   `/clear` forgets the reads.
 *
 * Run: node --import tsx src/scripts/test-edit-tools.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-edit-tools-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture, fixtureProfile } = await import("./fixtures/anthropicFixture.js");
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { withHarness } = await import("../harness/active.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { createAgentRuntime } = await import("../sdk/index.js");
const { fileReadTool } = await import("../tools/fileReadTool.js");
const { editDescription, fileEditTool } = await import("../tools/fileEditTool.js");
const { multiEditTool } = await import("../tools/multiEditTool.js");
const { fileWriteTool } = await import("../tools/fileWriteTool.js");
const { FileReadLedger } = await import("../tools/fileReads.js");
const { applyEditToContent } = await import("../tools/editCore.js");
const { decodeText, encodeText } = await import("../tools/textFormat.js");
type Ledger = InstanceType<typeof FileReadLedger>;
type ToolResult = Awaited<ReturnType<typeof fileEditTool.call>>;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const resolveSpec = (spec: Record<string, unknown>) =>
  resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses: { a: spec } } }],
    workspaceTrusted: true,
    env: {},
    name: "a",
  });
const builtIn = resolveSpec({});
const unchecked = resolveSpec({ tools: { readBeforeEdit: false } });

const text = (result: ToolResult) =>
  typeof result.content === "string" ? result.content : JSON.stringify(result.content);
const call = (tool: typeof fileEditTool, input: Record<string, unknown>, fileReads?: Ledger, harness = builtIn) =>
  withHarness(harness, () => tool.call(input, { cwd, ...(fileReads ? { fileReads } : {}) }));
async function ok(tool: typeof fileEditTool, input: Record<string, unknown>, fileReads?: Ledger): Promise<string> {
  const result = await call(tool, input, fileReads);
  assert.equal(result.isError, undefined, `no error: ${text(result).slice(0, 400)}`);
  return text(result);
}
async function fails(tool: typeof fileEditTool, input: Record<string, unknown>, fileReads?: Ledger): Promise<string> {
  const result = await call(tool, input, fileReads);
  assert.equal(result.isError, true, `an error: ${text(result).slice(0, 400)}`);
  return text(result);
}
async function file(name: string, data: string | Buffer): Promise<string> {
  await writeFile(path.join(cwd, name), data);
  return name;
}
const bytes = (name: string) => readFile(path.join(cwd, name));

console.log("Edit tools: file format");

await check("a blocked project memory write points only to an available memory tool", async () => {
  const { getProjectMemoryDir } = await import("../context/memory/memdir.js");
  const { memoryWriteTool } = await import("../tools/memoryWriteTool.js");
  const file_path = path.join(await getProjectMemoryDir(cwd), "topic.md");
  const input = { file_path, content: "note" };
  const denied = await fileWriteTool.call(input, { cwd, availableTools: [memoryWriteTool] });
  assert.equal(denied.isError, true);
  assert.match(text(denied), /outside the allowed roots.*MemoryWrite/);
  assert.doesNotMatch(text(await fileWriteTool.call(input, { cwd, availableTools: [] })), /MemoryWrite/);
  const other = { ...input, file_path: path.join(home, "memory", "topic.md") };
  assert.doesNotMatch(text(await fileWriteTool.call(other, { cwd, availableTools: [memoryWriteTool] })), /MemoryWrite/);
  await assert.rejects(readFile(file_path), { code: "ENOENT" });
});

await check("a CRLF file takes single- and multi-line edits, and every other byte stays", async () => {
  const name = await file("crlf.txt", "one\r\ntwo\r\nthree\r\nfour\r\n");
  await ok(fileEditTool, { file_path: name, old_string: "two", new_string: "2" });
  const multiLine = await ok(fileEditTool, { file_path: name, old_string: "three\nfour\n", new_string: "3\n4\n5\n" });
  assert.doesNotMatch(multiLine, /did not match exactly/, "LF in old_string matches CRLF exactly");
  assert.equal((await bytes(name)).toString("latin1"), "one\r\n2\r\n3\r\n4\r\n5\r\n");
  await ok(multiEditTool, {
    file_path: name,
    edits: [
      { old_string: "one\n2", new_string: "1\n2" },
      { old_string: "5\n", new_string: "" },
    ],
  });
  assert.equal((await bytes(name)).toString("latin1"), "1\r\n2\r\n3\r\n4\r\n");
});

await check("a file that mixes line breaks keeps the ones outside the edit", async () => {
  const name = await file("mixed.txt", "a\r\nb\r\nc\nd\r\n");
  await ok(fileEditTool, { file_path: name, old_string: "a\nb", new_string: "A\nB" });
  assert.equal((await bytes(name)).toString("latin1"), "A\r\nB\r\nc\nd\r\n");
});

await check("Read shows a CRLF file's lines without \\r, and a marked file without its mark", async () => {
  await file("show-crlf.txt", "first\r\nsecond\r\n");
  const crlf = await ok(fileReadTool as typeof fileEditTool, { file_path: "show-crlf.txt" });
  assert.match(crlf, /1\tfirst\n\s*2\tsecond\n/);
  assert.doesNotMatch(crlf, /\r/);
  await file("show-bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("héllo\n")]));
  const bom = await ok(fileReadTool as typeof fileEditTool, { file_path: "show-bom.txt" });
  assert.match(bom, /1\théllo/);
  assert.doesNotMatch(bom, /\uFEFF/);
});

await check("a UTF-8 file with a byte-order mark keeps it", async () => {
  const name = await file(
    "bom.txt",
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\r\nbeta\r\n")]),
  );
  await ok(fileEditTool, { file_path: name, old_string: "alpha\nbeta", new_string: "ALPHA\nBETA" });
  assert.deepEqual(
    await bytes(name),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("ALPHA\r\nBETA\r\n")]),
  );
});

await check("a UTF-16LE file is edited as text and stays UTF-16LE with its mark", async () => {
  const utf16 = (value: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, "utf16le")]);
  const name = await file("wide.txt", utf16("Grüße\r\nwelt\r\n"));
  await ok(fileEditTool, { file_path: name, old_string: "welt", new_string: "Welt" });
  assert.deepEqual(await bytes(name), utf16("Grüße\r\nWelt\r\n"));
  const read = await ok(fileReadTool as typeof fileEditTool, { file_path: name });
  assert.match(read, /1\tGrüße\n\s*2\tWelt/);
});

await check("UTF-16BE text round-trips through decode and encode", () => {
  const data = Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69, 0x00, 0x0a]);
  const decoded = decodeText(data, { strict: true });
  assert.equal(decoded.text, "hi\n");
  assert.deepEqual(decoded.format, { encoding: "utf16be", bom: true, eol: "\n" });
  assert.deepEqual(encodeText(decoded.text, decoded.format), data);
});

await check("a file that is not valid UTF-8 is refused and left as it was", async () => {
  const original = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x0a]);
  const name = await file("latin1.txt", original);
  const message = await fails(fileEditTool, { file_path: name, old_string: "x", new_string: "y" });
  assert.match(message, /not valid UTF-8/);
  assert.match(message, /Write/);
  assert.deepEqual(await bytes(name), original);
});

await check(
  "Write over a CRLF, marked file keeps its line breaks and mark; a new file is written as given",
  async () => {
    const name = await file("over.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("old\r\n")]));
    await ok(fileWriteTool as typeof fileEditTool, { file_path: name, content: "new\nlines\n" });
    assert.deepEqual(
      await bytes(name),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("new\r\nlines\r\n")]),
    );
    await ok(fileWriteTool as typeof fileEditTool, { file_path: "fresh.txt", content: "a\nb\n" });
    assert.equal((await bytes("fresh.txt")).toString("latin1"), "a\nb\n");
  },
);

console.log("Edit tools: matching");

await check("quotes, trailing whitespace, and indentation match in that order, and the result says so", async () => {
  const quotes = await file("quotes.txt", "say(\u201chi\u201d)\n");
  assert.match(
    await ok(fileEditTool, { file_path: quotes, old_string: 'say("hi")', new_string: 'say("yo")' }),
    /did not match exactly; it was matched where curly and straight quotes count as the same/,
  );
  const trailing = await file("trailing.txt", "if (x) {  \n  run();\t\n}\n");
  assert.match(
    await ok(fileEditTool, {
      file_path: trailing,
      old_string: "if (x) {\n  run();\n}",
      new_string: "if (x) {\n  walk();\n}",
    }),
    /spaces and tabs at line ends are ignored/,
  );
  assert.equal(await readFile(path.join(cwd, trailing), "utf8"), "if (x) {\n  walk();\n}\n");
  const indented = await file("indent.ts", "class A {\n    m() {\n        go();\n    }\n}\n");
  const message = await ok(fileEditTool, {
    file_path: indented,
    old_string: "m() {\n    go();\n}",
    new_string: "m() {\n    stop();\n    go();\n}",
  });
  assert.match(message, /indentation is ignored and new_string is re-indented/);
  assert.equal(
    await readFile(path.join(cwd, indented), "utf8"),
    "class A {\n    m() {\n        stop();\n        go();\n    }\n}\n",
  );
});

await check("an indentation match re-indents with the file's tabs", () => {
  const result = applyEditToContent("fn() {\n\t\tif (a) {\n\t\t\tb();\n\t\t}\n}\n", {
    old_string: "if (a) {\n\tb();\n}",
    new_string: "if (a) {\n\tb();\n\tc();\n}",
  });
  assert.equal(result.kind, "indentation");
  assert.equal(result.content, "fn() {\n\t\tif (a) {\n\t\t\tb();\n\t\t\tc();\n\t\t}\n}\n");
});

await check("an exact match wins over the looser ones", () => {
  const result = applyEditToContent("x = 1  \nx = 1\n", { old_string: "x = 1\n", new_string: "x = 2\n" });
  assert.equal(result.kind, "exact");
  assert.equal(result.content, "x = 1  \nx = 2\n");
});

await check("a loose match in several places is refused even with replace_all, giving their lines", () => {
  assert.throws(
    () =>
      applyEditToContent("a  \nb\nz\na\t\nb \n", {
        old_string: "a\nb",
        new_string: "c",
        replace_all: true,
      }),
    /matches 2 places when spaces and tabs at line ends are ignored, at lines 1, 4\. Include more surrounding lines/,
  );
});

await check("several exact matches give the line of each and suggest replace_all", async () => {
  const name = await file("dupes.txt", "x=1\ny=2\nx=1\nz=3\nx=1\n");
  const message = await fails(fileEditTool, { file_path: name, old_string: "x=1", new_string: "x=9" });
  assert.match(message, /old_string matches 3 places, at lines 1, 3, 5\. .*replace_all/);
});

await check("no match shows the closest lines with their numbers; nothing close says so", async () => {
  const name = await file(
    "near.js",
    "// header\nfunction add(a, b) {\n  return a + b;\n}\nfunction sub(a, b) {\n  return a - b;\n}\n",
  );
  const message = await fails(fileEditTool, {
    file_path: name,
    old_string: "function sub(a, b) {\n  return a-b;\n}",
    new_string: "x",
  });
  assert.match(message, /old_string not found\. The closest lines/);
  assert.match(message, /\n\s*5\tfunction sub\(a, b\) \{\n\s*6\t {2}return a - b;\n\s*7\t\}/);
  const far = await fails(fileEditTool, { file_path: name, old_string: "zzqq yyxx", new_string: "x" });
  assert.match(far, /no lines in the file are close to it/);
  const multi = await fails(multiEditTool, {
    file_path: name,
    edits: [
      { old_string: "// header", new_string: "// top" },
      { old_string: "function mul(a, b) {", new_string: "x" },
    ],
  });
  assert.match(multi, /^Error: edit #2 failed: old_string not found\. The closest lines/);
  assert.match(multi, /no changes written/);
  assert.match(await readFile(path.join(cwd, name), "utf8"), /^\/\/ header/);
});

console.log("Edit tools: read before change");

await check("an unread file cannot be edited, multi-edited, or overwritten; after Read it can", async () => {
  const ledger = new FileReadLedger();
  const name = await file("guarded.txt", "keep\n");
  assert.match(
    await fails(fileEditTool, { file_path: name, old_string: "keep", new_string: "kept" }, ledger),
    /guarded\.txt has not been read in this session\. Read it before you edit it\. Use the Read tool.*Shell output/,
  );
  assert.match(
    await fails(multiEditTool, { file_path: name, edits: [{ old_string: "keep", new_string: "kept" }] }, ledger),
    /has not been read/,
  );
  assert.match(
    await fails(fileWriteTool as typeof fileEditTool, { file_path: name, content: "gone\n" }, ledger),
    /Read it before you overwrite it/,
  );
  assert.equal(await readFile(path.join(cwd, name), "utf8"), "keep\n");
  await ok(fileReadTool as typeof fileEditTool, { file_path: name, offset: 1, limit: 1 }, ledger);
  await ok(fileEditTool, { file_path: name, old_string: "keep", new_string: "kept" }, ledger);
});

await check("a page beyond EOF neither establishes nor refreshes read evidence", async () => {
  const ledger = new FileReadLedger();
  const file_path = await file("range.txt", "a\nb\nc");
  const past = { file_path, offset: 10 };
  const write = { file_path: path.join(cwd, file_path), content: "overwrite" };
  assert.match(await ok(fileReadTool, past, ledger), /exceeds the file length/);
  assert.equal(ledger.size, 0);
  assert.match(await fails(fileWriteTool, write, ledger), /^Error: range\.txt has not been read/);

  // A narrow Read is enough for an exact edit. Neither an out-of-range
  // follow-up nor another session's Read can mask an intervening update.
  const range = { file_path, offset: 2, limit: 1 };
  assert.match(await ok(fileReadTool, range, ledger), /^range\.txt \(lines 2-2 of 3\)\n2\tb$/);
  await ok(fileEditTool, { file_path, old_string: "b", new_string: "B" }, ledger);
  assert.equal((await bytes(file_path)).toString(), "a\nB\nc");
  await file(file_path, "external\nB\nc");
  await ok(fileReadTool, past, ledger);
  await ok(fileReadTool, range, new FileReadLedger());
  assert.match(await fails(fileWriteTool, write, ledger), /^Error: range\.txt has changed/);
  assert.equal((await bytes(file_path)).toString(), "external\nB\nc");
  await ok(fileReadTool, range, ledger);
  await ok(fileEditTool, { file_path, old_string: "B", new_string: "BB" }, ledger);
  assert.equal((await bytes(file_path)).toString(), "external\nBB\nc");
});

if (process.platform !== "win32") {
  await check("shell views give one timely reminder, without granting the right to overwrite", async () => {
    const { bashTool } = await import("../tools/bashTool.js");
    const { ShellSession } = await import("../tools/shellSession.js");
    const shell = new ShellSession();
    const fileReads = new FileReadLedger();
    const file_path = await file("view.txt", "first draft\n");
    const context = { cwd, shell, fileReads, availableTools: [fileReadTool, fileWriteTool], messageId: "a" };
    const show = async (command: string, changes = {}, harness = builtIn) => {
      const result = await withHarness(harness, () => bashTool.call({ command }, { ...context, ...changes }));
      assert.equal(result.isError, false, text(result));
      return text(result);
    };
    const hint = /Shell output does not count as Read/;
    try {
      await file("2025", "numeric name\n");
      await file("long-view.txt", "x".repeat(1024));
      const small = resolveSpec({ tools: { config: { Bash: { maxOutputBytes: 200 } } } });
      assert.doesNotMatch(await show("cat long-view.txt", {}, small), hint);
      assert.doesNotMatch(await show("echo ok || cat missing.txt"), hint);
      assert.doesNotMatch(await show("false && cat view.txt; echo done"), hint);
      assert.doesNotMatch(await show("cd . && cat view.txt"), hint);
      assert.doesNotMatch(await show("echo 'cat view.txt'"), hint);
      assert.doesNotMatch(await show("cat missing.txt; echo trailer"), hint);
      assert.doesNotMatch(await show("cat view.txt", { availableTools: [fileReadTool] }), hint);
      assert.doesNotMatch(await show("cat view.txt", { availableTools: [fileWriteTool] }), hint);
      assert.doesNotMatch(await show("cat view.txt", { getPermissionMode: () => "plan" }), hint);
      assert.doesNotMatch(await show("cat view.txt", {}, unchecked), hint);
      const output = await show("echo header; cat view.txt; echo trailer");
      assert.match(output, hint);
      assert.match(output, /first draft/);
      assert.doesNotMatch(await show("cat view.txt"), hint);
      assert.match(await show("head -n 1 view.txt", { messageId: "b" }), hint);
      assert.match(await show("ls && cat 2025", { messageId: "numeric" }), hint);
      assert.equal(fileReads.size, 0);
      assert.match(await fails(fileWriteTool, { file_path, content: "lost" }, fileReads), /has not been read/);
      await ok(fileReadTool, { file_path }, fileReads);
      assert.doesNotMatch(await show("cat view.txt", { messageId: "c" }), hint);
      assert.doesNotMatch(await show("head -n 1 view.txt", { messageId: "c" }), hint);
      assert.equal((await bytes(file_path)).toString(), "first draft\n");
    } finally {
      await shell.close();
    }
  });
}

await check("a tool's own change counts as read; a change from elsewhere needs a new Read", async () => {
  const ledger = new FileReadLedger();
  const name = await file("moving.txt", "one\ntwo\n");
  await ok(fileReadTool as typeof fileEditTool, { file_path: name }, ledger);
  await ok(fileEditTool, { file_path: name, old_string: "one", new_string: "1" }, ledger);
  await ok(multiEditTool, { file_path: name, edits: [{ old_string: "two", new_string: "2" }] }, ledger);
  await ok(fileWriteTool as typeof fileEditTool, { file_path: name, content: "1\n2\n3\n" }, ledger);
  await ok(fileEditTool, { file_path: name, old_string: "3", new_string: "three" }, ledger);
  await writeFile(path.join(cwd, name), "1\n2\nthree\nfour\n");
  assert.match(
    await fails(fileEditTool, { file_path: name, old_string: "four", new_string: "4" }, ledger),
    /moving\.txt has changed since you last read it .*Read it again before you edit it/,
  );
  assert.match(
    await fails(fileWriteTool as typeof fileEditTool, { file_path: name, content: "x\n" }, ledger),
    /has changed since you last read it/,
  );
  await ok(fileReadTool as typeof fileEditTool, { file_path: name }, ledger);
  await ok(fileEditTool, { file_path: name, old_string: "four", new_string: "4" }, ledger);
});

await check("an external truncation or empty replacement invalidates a previous Read", async () => {
  for (const replace of [false, true]) {
    const ledger = new FileReadLedger();
    const file_path = await file(replace ? "replaced.txt" : "truncated.txt", "original\n");
    await ok(fileReadTool, { file_path }, ledger);
    if (replace) await rm(path.join(cwd, file_path));
    await file(file_path, "");
    const input = { file_path, content: "new contents\n" };
    assert.match(await fails(fileWriteTool, input, ledger), /has changed since you last read it/);
    assert.equal((await bytes(file_path)).length, 0);
    await ok(fileReadTool, { file_path }, ledger);
    await ok(fileWriteTool, input, ledger);
    assert.equal((await bytes(file_path)).toString(), input.content);
  }
});

await check("Write distinguishes a new file from filling an empty one, scoped to the session", async () => {
  const ledger = new FileReadLedger();
  const created = await ok(fileWriteTool, { file_path: "made/new.txt", content: "draft\n" }, ledger);
  assert.doesNotMatch(created, /previously empty/);
  await ok(fileEditTool, { file_path: "made/new.txt", old_string: "draft", new_string: "final" }, ledger);
  const empty = await file("empty.txt", "");
  const input = { file_path: empty, content: "filled\n" };
  assert.match(await ok(fileWriteTool, input, ledger), /Updated file: .*previously empty/);
  assert.doesNotMatch(await ok(fileWriteTool, { ...input, content: "again\n" }, ledger), /previously empty/);
  await file(empty, "");
  assert.match(await fails(fileWriteTool, input, ledger), /has changed since you last read it/);
  await ok(fileWriteTool, input, new FileReadLedger());
  assert.match(await fails(fileWriteTool, input, ledger), /has changed since you last read it/);
});

await check("tools.readBeforeEdit: false turns the check off, and the descriptions follow it", async () => {
  const ledger = new FileReadLedger();
  const name = await file("free.txt", "loose\n");
  const result = await call(
    fileEditTool,
    { file_path: name, old_string: "loose", new_string: "fine" },
    ledger,
    unchecked,
  );
  assert.equal(result.isError, undefined, text(result));
  const write = await call(
    fileWriteTool as typeof fileEditTool,
    { file_path: name, content: "x\n" },
    ledger,
    unchecked,
  );
  assert.equal(write.isError, undefined, text(write));
  await file(name, "");
  const overwrite = await call(fileWriteTool, { file_path: name, content: "y\n" }, ledger, unchecked);
  assert.equal(overwrite.isError, undefined, text(overwrite));
  assert.match(
    editDescription(true),
    /an edit to a file you have not read in this session, or that changed after you read it, fails/,
  );
  assert.doesNotMatch(editDescription(false), /fails\./);
  const described = (harness: typeof builtIn) =>
    withHarness(harness, () =>
      [fileEditTool.description, multiEditTool.description, fileWriteTool.description].join("\n"),
    );
  assert.match(described(builtIn), /have not read in this session/);
  assert.match(described(builtIn), /Overwriting an existing file fails unless you have read it/);
  assert.doesNotMatch(described(unchecked), /fails unless|have not read in this session|must have been read/);
});

await check("compact and full model requests agree about read evidence and edit semantics", async () => {
  const { toolToApiParam } = await import("../tools/Tool.js");
  const { interpreterHint, bashTool } = await import("../tools/bashTool.js");
  assert.match(interpreterHint("/usr/bin/zsh"), /zsh.*globs/);
  assert.equal(interpreterHint("bash"), "Runs bash.");
  assert.equal(interpreterHint("/private/unknown\ntext"), "Use portable shell syntax.");
  assert.equal(interpreterHint("/private/bash"), "Runs bash.");
  for (const compactDescriptions of [true, false]) {
    for (const readBeforeEdit of [true, false]) {
      const harness = resolveSpec({ tools: { compactDescriptions, readBeforeEdit } });
      const [read, edit, multi, write] = withHarness(harness, () =>
        [fileReadTool, fileEditTool, multiEditTool, fileWriteTool].map((tool) => toolToApiParam(tool).description!),
      );
      assert.match(read, /offset/);
      assert.match(edit, /replace_all/);
      assert.match(multi, /writes nothing|nothing is written/);
      assert.match(write, /CRLF/);
      if (compactDescriptions) {
        const bash = withHarness(harness, () => toolToApiParam(bashTool).description!);
        assert.equal(bash.includes("parallel Read"), readBeforeEdit);
        for (const tool of [edit, multi, write]) assert.equal(tool.includes("Shell views"), readBeforeEdit);
      }
      for (const guard of [edit, multi, write]) {
        assert.equal(guard.includes("this session"), readBeforeEdit);
        assert.equal(/unchanged|changed after/.test(guard), readBeforeEdit);
      }
    }
  }
});

await check("a copy of the ledger starts with its reads and keeps its own after", () => {
  const ledger = new FileReadLedger();
  ledger.record("/a", Buffer.from("a"));
  const copy = ledger.clone();
  copy.record("/b", Buffer.from("b"));
  assert.equal(copy.state("/a", Buffer.from("a")), "read");
  assert.equal(ledger.state("/b", Buffer.from("b")), "unread");
  assert.equal(ledger.state("/a", Buffer.from("A")), "changed");
});

console.log("Edit tools: in a session");

const fixture = createAnthropicFixture();
await fixture.start();
await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  JSON.stringify({ model: "fixture-model", models: { "fixture-model": fixtureProfile(fixture.baseURL) } }),
);

/** The text of every tool result in the last request, in order. */
function toolResults(): string[] {
  const last = fixture.requests.at(-1);
  const messages = (last?.body.messages as { content: unknown }[]) ?? [];
  return messages.flatMap((message) =>
    Array.isArray(message.content)
      ? (message.content as { type: string; content?: unknown }[])
          .filter((block) => block.type === "tool_result")
          .map((block) =>
            typeof block.content === "string"
              ? block.content
              : ((block.content as { text?: string }[]) ?? []).map((part) => part.text ?? "").join(""),
          )
      : [],
  );
}

await check("a session requires a Read before an Edit, and /clear forgets its reads", async () => {
  resetSettingsCache();
  const runtime = await createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn() {}, error() {} },
  });
  try {
    const session = await runtime.createSession({
      persist: false,
      handlers: { permission: () => ({ decision: "allow_once" }) },
    });
    await file("session.txt", "alpha\n");
    const editTo = (value: string) => ({
      kind: "tool" as const,
      name: "Edit",
      input: { file_path: "session.txt", old_string: value, new_string: `${value}!` },
    });
    fixture.script([
      editTo("alpha"),
      { kind: "tool", name: "Read", input: { file_path: "session.txt" } },
      editTo("alpha"),
      { kind: "text", text: "done" },
    ]);
    await session.send("change the file");
    const [refused, read, edited] = toolResults();
    assert.match(refused, /session\.txt has not been read in this session/);
    assert.match(read, /1\talpha/);
    assert.match(edited, /^Updated file: /);
    assert.equal(await readFile(path.join(cwd, "session.txt"), "utf8"), "alpha!\n");

    await session.send("/clear");
    fixture.script([editTo("alpha!"), { kind: "text", text: "done" }]);
    await session.send("change it again");
    assert.match(toolResults().at(-1) ?? "", /has not been read in this session/);
    if (process.platform !== "win32") {
      fixture.script([
        { kind: "tool", name: "Bash", input: { command: "cat session.txt; echo checked" } },
        { kind: "tool", name: "Read", input: { file_path: "session.txt" } },
        editTo("alpha!"),
        { kind: "text", text: "done" },
      ]);
      await session.send("inspect then edit");
      const [view, page, update] = toolResults().slice(-3);
      assert.match(view, /Shell output does not count as Read/);
      assert.match(page, /^session\.txt .*\n1\talpha!/);
      assert.match(update, /^Updated file: /);
      assert.equal(await readFile(path.join(cwd, "session.txt"), "utf8"), "alpha!!\n");
    }
    assert.equal(fixture.remaining(), 0, "every scripted reply was used");
    await session.close();
  } finally {
    await runtime.dispose();
  }
});

await fixture.close();
process.chdir(os.tmpdir());
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
console.log(`\nEdit tools: ${passed} passed, 0 failed.`);
