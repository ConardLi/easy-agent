import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Tool } from "../tools/Tool.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "easy-edit-feedback-")));
const cwd = join(root, "workspace");
const alias = join(root, "alias");
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_)/.test(key)) delete process.env[key];
}
process.env.HOME = process.env.USERPROFILE = cwd;
const { trustProjectForSession } = await import("../config/globalState.js");
const { applyLspServers, stopAllLspServers, findLspServer } = await import("../services/lsp/runtime.js");
const { runTools } = await import("../core/agenticLoop.js");
const { lspTool } = await import("../tools/lspTool.js");
const { LspServerSchema } = await import("../services/lsp/schema.js");
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { withHarness } = await import("../harness/active.js");
const { fileEditTool } = await import("../tools/fileEditTool.js");
const { multiEditTool } = await import("../tools/multiEditTool.js");
const { fileWriteTool } = await import("../tools/fileWriteTool.js");
const { FileReadLedger } = await import("../tools/fileReads.js");
const { setAdditionalAllowedRoots } = await import("../tools/pathUtils.js");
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
  await mkdir(cwd);
  await symlink(cwd, alias, process.platform === "win32" ? "junction" : "dir");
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
    const client = findLspServer(file_path)!.client;
    const latest = () => client.request("fixture/latest", { uri: pathToFileURL(file_path).href });
    const disabled = await run(fileWriteTool, { content: "ERRhidden" }, { editDiagnostics: false });
    assert.doesNotMatch(disabled, /ERRhidden/);
    assert.doesNotMatch(await run(fileWriteTool, { content: "ERRexcluded" }, { exclude: ["LSP"] }), /ERRexcluded/);
    for (const [index, context] of [
      { sessionPermissionRules: { allow: [], deny: ["LSP"] } },
      { permissionSettings: { mode: "default", allow: [], deny: ["LSP(a file.ts)"] } },
      { availableTools: [fileWriteTool] },
    ].entries()) {
      const denied = await withHarness(spec({}), () =>
        fileWriteTool.call({ file_path, content: "ERRdenied" + index }, { cwd, ...context }),
      );
      assert.equal(denied.isError, undefined);
      assert.doesNotMatch(String(denied.content), /ERRdenied/);
    }
    const runInLoop = async (deny: string[]) =>
      withHarness(spec({}), () =>
        runTools(
          [{ type: "tool_use", id: "write", name: "Write", input: { file_path, content: "ERRloop" + deny.length } }],
          { cwd },
          { availableTools: [fileWriteTool, lspTool], permissionSettings: { mode: "default", allow: ["Write"], deny } },
        ),
      );
    assert.doesNotMatch(String((await runInLoop(["LSP"])).executions[0]!.result.content), /ERRloop/);
    assert.equal(
      await latest(),
      "ERRnew ERRnew ERRthird ERRfourth WARNnext",
      "no forbidden revision reached the server",
    );
    assert.match(String((await runInLoop([])).executions[0]!.result.content), /ERRloop0/);
    const throughAlias = (content: string, deny: string[] = []) =>
      withHarness(spec({}), () =>
        fileWriteTool.call(
          { file_path: "a file.ts", content },
          { cwd: alias, sessionPermissionRules: { allow: [], deny } },
        ),
      );
    assert.match(String((await throughAlias("ERRalias")).content), /ERRalias/);
    assert.equal(await latest(), "ERRalias", "the server sees the canonical URI");
    for (const deniedPath of ["a file.ts", join(alias, "a file.ts"), file_path]) {
      const denied = await throughAlias("ERRblocked", [`LSP(${deniedPath})`]);
      assert.equal(denied.isError, undefined);
      assert.doesNotMatch(String(denied.content), /ERRblocked/);
      assert.equal(await latest(), "ERRalias", "path-specific denies still apply through an alias");
    }
    await rm(file_path);
    assert.match(await run(fileWriteTool, { content: "ERRcreated" }), /ERRcreated/);
    {
      const start = Date.now();
      const slow = await run(fileWriteTool, { content: "HANG" }, { diagnosticTimeoutMs: 80 });
      assert.match(slow, /Updated file/);
      assert.equal(await readFile(file_path, "utf8"), "HANG");
      assert.ok(Date.now() - start < 1500);
      const recovered = await run(fileWriteTool, { content: "ERRafter" }, { diagnosticTimeoutMs: 80 });
      assert.doesNotMatch(recovered, /ERRafter/, "skip comparison without the original snapshot");
      assert.equal(await latest(), "ERRafter", "sync the successful write even if the first snapshot timed out");
    }
    await stopAllLspServers();
  }
  const formatter = (code: string) => ({ formatters: { ".ts": [process.execPath, "-e", code] } });
  const upper = formatter('process.stdout.write(require("fs").readFileSync(0,"utf8").toUpperCase())');
  const untrusted = await run(fileWriteTool, { content: "first" }, upper);
  assert.match(untrusted, /trusted workspace/i);
  assert.equal(await readFile(file_path, "utf8"), "first");
  await trustProjectForSession(cwd);
  await trustProjectForSession(alias);
  const linked = await withHarness(spec(upper), () =>
    fileWriteTool.call({ file_path: "linked.ts", content: "linked" }, { cwd: alias }),
  );
  assert.equal(linked.isError, undefined, String(linked.content));
  assert.equal(await readFile(join(cwd, "linked.ts"), "utf8"), "LINKED");
  const missing = join(root, "missing");
  const brokenAlias = join(root, "broken-alias");
  await symlink(missing, brokenAlias, process.platform === "win32" ? "junction" : "dir");
  const broken = await withHarness(spec({}), () =>
    fileWriteTool.call({ file_path: "new.ts", content: "denied" }, { cwd: brokenAlias }),
  );
  assert.equal(broken.isError, true);
  await assert.rejects(lstat(missing), { code: "ENOENT" });
  const outside = join(root, "outside.ts");
  setAdditionalAllowedRoots([root]);
  try {
    const extra = await withHarness(spec(upper), () =>
      fileWriteTool.call({ file_path: outside, content: "outside" }, { cwd: alias }),
    );
    assert.equal(extra.isError, undefined, String(extra.content));
    assert.equal(await readFile(outside, "utf8"), "outside", "additional roots do not opt in to workspace formatting");
  } finally {
    setAdditionalAllowedRoots([]);
  }
  const controller = new AbortController();
  const pending = withHarness(spec(formatter("setInterval(()=>{},100)")), () =>
    fileWriteTool.call({ file_path, content: "cancelled" }, { cwd, abortSignal: controller.signal }),
  );
  setTimeout(() => controller.abort(), 100);
  assert.equal((await pending).isError, true);
  assert.equal(await readFile(file_path, "utf8"), "first");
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
  // A successful exit with nonempty stdout cannot certify a truncated input.
  // Exceed the pipe buffer so closing stdin interrupts an outstanding write.
  const complete = "x".repeat(2 * 1024 * 1024);
  const premature = formatter('require("fs").closeSync(0); process.stdout.write("partial"); setTimeout(()=>{},50)');
  const kept = await run(fileWriteTool, { file_path: created, content: complete }, premature, ledger);
  assert.match(kept, /formatting failed/i);
  assert.ok((await readFile(created, "utf8")) === complete, "keep the complete edit on a broken pipe");
  assert.equal(ledger.state(created, Buffer.from(complete)), "read");
  for (const code of ["process.exit(1)", "process.stdout.write('')", "setInterval(()=>{},100)"]) {
    const result = await run(fileWriteTool, { content: "keep" }, { ...formatter(code), formatterTimeoutMs: 300 });
    assert.match(result, /formatting failed/i);
    assert.equal(await readFile(file_path, "utf16le"), "\ufeffkeep");
  }
  console.log("Edit feedback: push, pull, before/after, timeout, trust, formatting and ledger passed");
} finally {
  await stopAllLspServers();
  await rm(root, { recursive: true, force: true });
}
