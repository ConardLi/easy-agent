/**
 * Harness packages: `eagent harness init`, `loadHarnessPackage()`, and
 * `--harness <package>` in headless, `harness show`/`diff`, RPC, and ACP.
 *
 * Offline: sessions run against the scripted Anthropic fixture.
 *
 * Run: node --import tsx src/scripts/test-harness-package.ts
 */

import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-harness-package-")));
const home = path.join(root, "home");
const project = path.join(root, "project");
await Promise.all([home, project].map((dir) => mkdir(dir, { recursive: true })));
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(project);

const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
const { initHarnessPackage } = await import("../entrypoint/harnessInit.js");
const { loadHarnessPackage } = await import("../sdk/experimental.js");
const { createAgentRuntime, isAgentSdkError } = await import("../sdk/index.js");

const CLI = path.join(import.meta.dirname, "..", "entrypoint", "cli.ts");
const TSX = import.meta.resolve("tsx");
const childEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, NO_COLOR: "1", HOME: home, USERPROFILE: home };
if (process.env.SystemRoot) childEnv.SystemRoot = process.env.SystemRoot;

let passed = 0;
async function check(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
}

function cli(args: string[], cwd = project): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["--import", TSX, CLI, ...args],
      { cwd, env: childEnv, timeout: 90_000 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

const offeredTools = (index = 0) =>
  ((fixture.requests[index]?.body.tools as Array<{ name: string }> | undefined) ?? []).map((tool) => tool.name);

const pkg = path.join(root, "word-counter");

try {
  await check("harness init writes package.json, agent.mjs, a test, and a README", async () => {
    const created = await initHarnessPackage(pkg);
    assert.equal(created.name, "word-counter");
    assert.deepEqual(
      [...created.files].sort(),
      ["README.md", "agent.mjs", "package.json", "test/agent.test.mjs"].sort(),
    );
    const manifest = JSON.parse(await readFile(path.join(pkg, "package.json"), "utf8"));
    assert.equal(manifest.name, "word-counter");
    assert.equal(manifest.type, "module");
    assert.deepEqual(manifest.eagent, { harness: "./agent.mjs" });
    assert.ok(manifest.peerDependencies.eagent);
    const agent = await readFile(path.join(pkg, "agent.mjs"), "utf8");
    assert.match(agent, /export default function agent\(\{ defineHarness, defineTool, definePromptSection \}\)/);
    assert.doesNotMatch(agent, /from "eagent/, "the module gets the define functions instead of importing them");
  });

  await check("harness init keeps existing files and writes nothing", async () => {
    const before = await readFile(path.join(pkg, "agent.mjs"), "utf8");
    await writeFile(path.join(pkg, "agent.mjs"), "// mine\n");
    await assert.rejects(initHarnessPackage(pkg), /already has package\.json, agent\.mjs/);
    assert.equal(await readFile(path.join(pkg, "agent.mjs"), "utf8"), "// mine\n");
    await writeFile(path.join(pkg, "agent.mjs"), before);
    const partial = path.join(root, "partial");
    await mkdir(partial);
    await writeFile(path.join(partial, "README.md"), "kept\n");
    await assert.rejects(initHarnessPackage(partial), /already has README\.md; nothing was written/);
    assert.deepEqual(await readdir(partial), ["README.md"]);
    await assert.rejects(initHarnessPackage(path.join(root, "Bad Name")), /cannot name the Agent/);
    const named = await initHarnessPackage(path.join(root, "Some Dir"), "renamed");
    assert.equal(named.name, "renamed");
  });

  await check("the scaffold's own tests pass against this build", async () => {
    // `eagent` resolves to this checkout, whose dist/ the build wrote.
    await mkdir(path.join(pkg, "node_modules"), { recursive: true });
    await symlink(path.join(import.meta.dirname, "..", ".."), path.join(pkg, "node_modules", "eagent"), "junction");
    const result = await new Promise<{ code: number; output: string }>((resolve) => {
      const child = execFile(
        process.execPath,
        // TAP on every Node version: Node 24 prints a different report by default.
        ["--test", "--test-reporter=tap"],
        { cwd: pkg, env: childEnv, timeout: 120_000 },
        (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
      );
      child.stdin?.end();
    });
    assert.equal(result.code, 0, result.output.slice(-2_000));
    assert.match(result.output, /# pass 2/);
  });

  await check("eagent harness init from the command line; a second run fails", async () => {
    const first = await cli(["harness", "init", "cli-agent"]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Created the Harness package "cli-agent"/);
    assert.match(first.stdout, /eagent --harness \./);
    const second = await cli(["harness", "init", "cli-agent"]);
    assert.equal(second.code, 1);
    assert.match(second.stderr, /already has .*nothing was written/);
    const misplaced = await cli(["harness", "show", "--name", "x"]);
    assert.equal(misplaced.code, 1, "--name belongs to init only");
  });

  await check("loadHarnessPackage reads a package directory, its module, and npm:<name>", async () => {
    const fromDir = await loadHarnessPackage(pkg, { cwd: project });
    assert.equal(fromDir.name, "word-counter");
    assert.deepEqual(
      fromDir.tools.map((tool) => tool.name),
      ["CountWords"],
    );
    assert.deepEqual(
      fromDir.promptSections.map((section) => section.name),
      ["house_rules"],
    );
    const fromModule = await loadHarnessPackage(path.relative(project, path.join(pkg, "agent.mjs")), { cwd: project });
    assert.equal(fromModule.name, "word-counter");
    const consumer = path.join(root, "consumer", "nested");
    await mkdir(path.join(root, "consumer", "node_modules", "@team"), { recursive: true });
    await mkdir(consumer, { recursive: true });
    await symlink(pkg, path.join(root, "consumer", "node_modules", "@team", "word-counter"), "junction");
    const fromNpm = await loadHarnessPackage("npm:@team/word-counter", { cwd: consumer });
    assert.equal(fromNpm.name, "word-counter");
  });

  await check("loadHarnessPackage rejects what is not a Harness package", async () => {
    const bad = path.join(root, "bad");
    await mkdir(bad);
    const reject = async (reference: string, pattern: RegExp) => {
      const error = await loadHarnessPackage(reference, { cwd: bad }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      assert.ok(isAgentSdkError(error, "harness"), `${reference}: ${String(error)}`);
      assert.match((error as Error).message, pattern);
    };
    await writeFile(path.join(bad, "package.json"), JSON.stringify({ name: "bad" }));
    await reject(bad, /has no "eagent": \{ "harness": "<module>" \} entry/);
    await writeFile(path.join(bad, "package.json"), JSON.stringify({ name: "bad", eagent: { harness: "../x.mjs" } }));
    await reject(bad, /must name a module inside the package/);
    await writeFile(path.join(bad, "object.mjs"), "export default { name: 'x' };\n");
    await reject("./object.mjs", /default export must be a function/);
    await writeFile(path.join(bad, "forged.mjs"), "export default () => ({ name: 'x', spec: {}, tools: [] });\n");
    await reject("./forged.mjs", /must return the value of the defineHarness\(\) it is given/);
    await writeFile(path.join(bad, "broken.mjs"), "export default (\n");
    await reject("./broken.mjs", /cannot be loaded/);
    await reject("npm:not-installed-anywhere", /is not installed in node_modules/);
    await reject("npm:../escape", /Not an npm package name/);
    await writeFile(
      path.join(bad, "invalid.mjs"),
      "export default ({ defineHarness }) => defineHarness({ name: 'bad agent' });\n",
    );
    const invalid = await loadHarnessPackage("./invalid.mjs", { cwd: bad }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    assert.ok(isAgentSdkError(invalid, "harness"), "defineHarness() validation reaches the caller");
  });

  await check("a runtime with the package offers only its tool and runs it", async () => {
    const harness = await loadHarnessPackage(pkg, { cwd: project });
    const runtime = await createAgentRuntime({ cwd: project, harness, services: false, hardenPrivateData: false });
    try {
      const inventory = await runtime.getInventory();
      assert.ok(inventory.tools.some((tool) => tool.name === "CountWords"));
      assert.ok(inventory.codeComponents.some((item) => item.name === "CountWords" && item.harness === "word-counter"));
      fixture.requests.length = 0;
      fixture.script([
        { kind: "tool", name: "CountWords", input: { text: "to be or not to be" } },
        { kind: "text", text: "Six words." },
      ]);
      const session = await runtime.createSession();
      const result = await session.send("How many words are in 'to be or not to be'?");
      assert.equal(result.reason, "completed");
      assert.deepEqual(offeredTools(), ["CountWords"]);
      const system = JSON.stringify(fixture.requests[0]?.system);
      assert.match(system, /You are word-counter, a concise assistant\./);
      assert.match(system, /Use CountWords whenever the user asks how long a text is\./);
      assert.match(system, /Never invent a number\./);
      assert.match(JSON.stringify(fixture.requests[1]?.messages), /6 words/);
    } finally {
      await runtime.dispose();
    }
  });

  await check("--harness <dir> in headless mode, and harness show/diff read the package", async () => {
    fixture.requests.length = 0;
    fixture.script([
      { kind: "tool", name: "CountWords", input: { text: "one two three" } },
      { kind: "text", text: "Three words." },
    ]);
    const run = await cli(["--harness", pkg, "-p", "Count: one two three"]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Three words\./);
    assert.deepEqual(offeredTools(), ["CountWords"]);
    assert.match(JSON.stringify(fixture.requests[1]?.messages), /3 words/);

    const shown = await cli(["harness", "show", pkg, "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    const resolved = JSON.parse(shown.stdout) as { harness: { values: Record<string, { value: unknown }> } };
    assert.deepEqual(resolved.harness.values["tools.include"]?.value, ["CountWords"]);
    const diff = await cli(["harness", "diff", "minimal", pkg]);
    assert.equal(diff.code, 0, diff.stderr);
    assert.match(diff.stdout, /tools\.include/);
    const withPrompt = await cli(["harness", "diff", "minimal", pkg, "--prompt", "hi"]);
    assert.equal(withPrompt.code, 1);
    assert.match(withPrompt.stderr, /does not run Harness packages/);
    const missing = await cli(["--harness", path.join(root, "nowhere.mjs"), "-p", "hi"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /--harness: .*cannot be loaded/);
  });

  await check("--harness <package> reaches RPC and ACP runtimes", async () => {
    type Request = { method: string; params: unknown | ((previous: unknown[]) => unknown) };
    const exchange = async (mode: string, requests: Request[]) => {
      const child: ChildProcessWithoutNullStreams = spawn(
        process.execPath,
        ["--import", TSX, CLI, mode, "--harness", pkg],
        { cwd: project, env: childEnv, stdio: ["pipe", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const results = new Map<number, unknown>();
      const waiting = new Map<number, (value: unknown) => void>();
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown; method?: string };
        if (message.id === undefined || message.method !== undefined) return;
        results.set(message.id, message.error ? { error: message.error } : message.result);
        waiting.get(message.id)?.(results.get(message.id));
      });
      const out: unknown[] = [];
      try {
        for (const [index, request] of requests.entries()) {
          const id = index + 1;
          const reply = new Promise((resolve, reject) => {
            waiting.set(id, resolve);
            setTimeout(() => reject(new Error(`${mode} ${request.method} timed out\n${stderr}`)), 60_000).unref();
          });
          const params = typeof request.params === "function" ? request.params(out) : request.params;
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: request.method, params })}\n`);
          out.push(await reply);
        }
      } finally {
        const exited = new Promise((resolve) => child.once("close", resolve));
        child.stdin.end();
        child.kill();
        // Windows keeps the working directory busy until the child is gone.
        await exited;
      }
      return out;
    };

    const [, inventory] = await exchange("--rpc", [
      { method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "test-harness-package" } } },
      { method: "runtime/inventory", params: {} },
    ]);
    const tools = (inventory as { tools: Array<{ name: string; harness?: string }> }).tools;
    assert.ok(
      tools.some((tool) => tool.name === "CountWords"),
      JSON.stringify(inventory).slice(0, 500),
    );

    fixture.requests.length = 0;
    fixture.script([{ kind: "text", text: "Hello from ACP." }]);
    const replies = await exchange("--acp", [
      { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { method: "session/new", params: { cwd: project, mcpServers: [] } },
      {
        method: "session/prompt",
        params: (previous: unknown[]) => ({
          sessionId: (previous[1] as { sessionId: string }).sessionId,
          prompt: [{ type: "text", text: "Say hello." }],
        }),
      },
    ]);
    assert.equal((replies[2] as { stopReason?: string }).stopReason, "end_turn", JSON.stringify(replies));
    assert.deepEqual(offeredTools(), ["CountWords"]);
    assert.match(JSON.stringify(fixture.requests[0]?.system), /You are word-counter/);
  });
} finally {
  await fixture.close();
  // Windows cannot remove the working directory of a live process.
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log(`\nharness-package: ${passed} checks passed`);
