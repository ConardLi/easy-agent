import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Tool } from "../tools/Tool.js";

const cwd = await realpath(await mkdtemp(join(tmpdir(), "easy-edit-feedback-")));
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_)/.test(key)) delete process.env[key];
}
process.env.HOME = process.env.USERPROFILE = cwd;
const { trustProjectForSession } = await import("../config/globalState.js");
const { applyLspServers, stopAllLspServers } = await import("../services/lsp/runtime.js");
const { LspServerSchema } = await import("../services/lsp/schema.js");
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { withHarness } = await import("../harness/active.js");
const { fileEditTool } = await import("../tools/fileEditTool.js");
const { multiEditTool } = await import("../tools/multiEditTool.js");
const { fileWriteTool } = await import("../tools/fileWriteTool.js");
const { FileReadLedger } = await import("../tools/fileReads.js");
const server = fileURLToPath(new URL("./fixtures/editLsp.mjs", import.meta.url));
const file_path = join(cwd, "a file.ts");
const spec = (tools: Record<string, unknown>) =>
  resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses: { test: { tools } } } }],
    name: "test",
    env: {},
    workspaceTrusted: true,
  });

async function run(
  tool: Tool,
  input: Record<string, unknown>,
  tools: Record<string, unknown> = {},
  fileReads?: InstanceType<typeof FileReadLedger>,
) {
  const harness = spec(tools);
  assert.deepEqual(
    harness.issues.filter((i) => i.level === "error"),
    [],
  );
  const result = await withHarness(harness, () => tool.call({ file_path, ...input }, { cwd, fileReads }));
  assert.equal(result.isError, undefined, String(result.content));
  return String(result.content);
}
try {
  for (const pull of [false, true]) {
    const config = LspServerSchema.parse({
      command: process.execPath,
      args: [server, ...(pull ? ["--pull"] : [])],
      extensionToLanguage: { ".ts": "typescript" },
    });
    assert.deepEqual(await applyLspServers([{ name: "fixture", cwd, config }]), []);
    await writeFile(file_path, "ERRold\nfoo\n");
    const edit = await run(fileEditTool, { old_string: "foo", new_string: "ERRnew WARNnew" });
    assert.match(edit, /2:1.*ERRnew/);
    assert.doesNotMatch(edit, /ERRold|ERRstale/);
    const multi = await run(multiEditTool, { edits: [{ old_string: "ERRold", new_string: "prefix\nERRold ERRnext" }] });
    assert.match(multi, /2:1.*ERRnext/);
    assert.doesNotMatch(multi, /ERRold|ERRnew|WARN|ERRstale/);
    const write = await run(
      fileWriteTool,
      { content: "ERRnew ERRnew ERRthird ERRfourth WARNnext" },
      { diagnosticLimit: 2 },
    );
    assert.match(write, /ERRnew/);
    assert.match(write, /ERRthird/);
    assert.doesNotMatch(write, /ERRfourth|WARN|ERRstale/);
    const disabled = await run(fileWriteTool, { content: "ERRhidden" }, { editDiagnostics: false });
    assert.doesNotMatch(disabled, /ERRhidden/);
    assert.doesNotMatch(await run(fileWriteTool, { content: "ERRexcluded" }, { exclude: ["LSP"] }), /ERRexcluded/);
    await rm(file_path);
    assert.match(await run(fileWriteTool, { content: "ERRcreated" }), /ERRcreated/);
    if (!pull) {
      const start = Date.now();
      const slow = await run(fileWriteTool, { content: "HANG" }, { diagnosticTimeoutMs: 80 });
      assert.match(slow, /Updated file/);
      assert.equal(await readFile(file_path, "utf8"), "HANG");
      assert.ok(Date.now() - start < 1500);
    }
    await stopAllLspServers();
  }
  const formatter = (code: string) => ({ formatters: { ".ts": [process.execPath, "-e", code] } });
  const upper = formatter('process.stdout.write(require("fs").readFileSync(0,"utf8").toUpperCase())');
  const untrusted = await run(fileWriteTool, { content: "first" }, upper);
  assert.match(untrusted, /trusted workspace/i);
  assert.equal(await readFile(file_path, "utf8"), "first");
  await trustProjectForSession(cwd);
  const raced = join(cwd, "raced.ts");
  const concurrent = formatter(
    'require("fs").writeFileSync("raced.ts","independent edit"); process.stdout.write("formatted")',
  );
  const refused = await withHarness(spec(concurrent), () =>
    fileWriteTool.call({ file_path: raced, content: "draft" }, { cwd }),
  );
  assert.equal(refused.isError, true);
  assert.equal(await readFile(raced, "utf8"), "independent edit");
  const blocked = resolveHarnessFromInputs({
    layers: [],
    env: {},
    workspaceTrusted: true,
    spec: { tools: upper, sandbox: { enabled: true } },
  });
  const skipped = await withHarness(blocked, () => fileWriteTool.call({ file_path, content: "unformatted" }, { cwd }));
  assert.match(String(skipped.content), /skipped by sandbox/);
  assert.equal(await readFile(file_path, "utf8"), "unformatted");
  await writeFile(file_path, Buffer.from("\ufeffone\r\n", "utf16le"));
  const formatted = await run(multiEditTool, { edits: [{ old_string: "one", new_string: "two" }] }, upper);
  assert.match(formatted, /formatted/i);
  assert.equal(await readFile(file_path, "utf16le"), "\ufeffTWO\r\n");
  const ledger = new FileReadLedger();
  const created = join(cwd, "new file.ts");
  await run(fileWriteTool, { file_path: created, content: "first" }, upper, ledger);
  await run(fileEditTool, { file_path: created, old_string: "FIRST", new_string: "second" }, upper, ledger);
  assert.equal(await readFile(created, "utf8"), "SECOND");
  for (const code of ["process.exit(1)", "process.stdout.write('')", "setInterval(()=>{},100)"]) {
    const result = await run(fileWriteTool, { content: "keep" }, { ...formatter(code), formatterTimeoutMs: 300 });
    assert.match(result, /formatting failed/i);
    assert.equal(await readFile(file_path, "utf16le"), "\ufeffkeep");
  }
  console.log("Edit feedback: push, pull, before/after, timeout, trust, formatting and ledger passed");
} finally {
  await stopAllLspServers();
  await rm(cwd, { recursive: true, force: true });
}
