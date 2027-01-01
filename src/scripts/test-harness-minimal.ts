/**
 * The built-in `minimal` Agent.
 *
 *   [1] the official spec: Read, Write, Edit, and Bash, a short identity,
 *       every feature and context source set, nothing about permissions or
 *       the sandbox; how it resolves, lists, reads, and exports;
 *   [2] a user's `harnesses.minimal` over it: only the changes are stored,
 *       writing the shipped values or deleting the entry restores it, it
 *       extends nothing else, it cannot be renamed; how user and project
 *       settings layer over it;
 *   [3] inheritance: an Agent in `harnesses` and a `defineHarness()`
 *       definition that extend it, with the user's changes;
 *   [4] sessions: a multi-turn chat with tool calls, permission
 *       confirmation, a deny rule, an untrusted workspace's settings, and a
 *       saved session that resumes with `minimal`;
 *   [5] selection from every entry: the SDK, Headless `--harness`, RPC
 *       `initialize`, `harness/list` (the desktop Agent list), and the
 *       workspace's default Agent;
 *   [6] goldens: the first request a `minimal` session sends, and the
 *       request comparison of `default` and `minimal`
 *       (`__golden__/harness-minimal.golden.txt`). Normalized: temp paths,
 *       the date, the operating system, the project memory key, and the
 *       PowerShell tool, which only Windows has.
 *
 * Run:    node --import tsx src/scripts/test-harness-minimal.ts
 * Update: node --import tsx src/scripts/test-harness-minimal.ts --update
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_PATH = path.join(PROJECT_ROOT, "src", "entrypoint", "cli.ts");
const TSX_IMPORT = import.meta.resolve("tsx");
const GOLDEN_PATH = path.join(import.meta.dirname, "__golden__", "harness-minimal.golden.txt");
const UPDATE = process.argv.includes("--update");
const MINIMAL_TOOLS = ["Read", "Write", "Edit", "Bash"];

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-harness-minimal-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
const untrustedCwd = path.join(root, "untrusted");
await Promise.all([home, cwd, untrustedCwd].map((dir) => mkdir(dir, { recursive: true })));
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.SHELL = "bash";
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
const settingsFile = path.join(home, ".easy-agent", "settings.json");
const baseSettings = JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;
async function writeUserSettings(extra: Record<string, unknown> = {}): Promise<void> {
  await writeFile(settingsFile, JSON.stringify({ ...baseSettings, ...extra }, null, 2));
}
const userSettings = async () => JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;
await writeUserSettings();

const sdk = await import("../sdk/index.js");
const experimental = await import("../sdk/experimental.js");
const { MINIMAL_IDENTITY, MINIMAL_SPEC } = await import("../harness/presets.js");
const { HarnessSpecSchema } = await import("../harness/spec.js");
const { HARNESS_KEYS } = await import("../harness/keys.js");
const { resolveHarness } = await import("../harness/resolve.js");
const { formatRequestDiff } = await import("../harness/format.js");
const { trustProjectForSession } = await import("../config/globalState.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type SessionEvent = import("../sdk/index.js").SessionEvent;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const logger = { warn: () => {}, error: () => {} };
async function withRuntime<T>(
  options: Omit<import("../sdk/index.js").AgentRuntimeOptions, "cwd"> & { cwd?: string },
  fn: (runtime: AgentRuntime) => Promise<T>,
): Promise<T> {
  const runtime = await sdk.createAgentRuntime({ cwd, services: false, logger, ...options });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

const requestTools = (index = -1): string[] =>
  ((fixture.requests.at(index)?.body.tools as Array<{ name: string }>) ?? []).map((tool) => tool.name);
const requestSystem = (index = -1): string => JSON.stringify(fixture.requests.at(index)?.body.system ?? "");
type Completed = Extract<SessionEvent, { type: "tool_completed" }>;
const completed = (events: SessionEvent[]): Completed[] =>
  events.flatMap((event) => (event.type === "tool_completed" ? [event] : []));
const contentOf = (event: Completed | undefined): string => {
  assert.ok(event, "the tool call completed");
  return typeof event.result.content === "string" ? event.result.content : JSON.stringify(event.result.content);
};
/** The platform's other shell tool, offered by `default` only on Windows. */
const PLATFORM_TOOLS = process.platform === "win32" ? ["PowerShell"] : [];

function runCli(
  args: string[],
  options: { input?: string; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_PATH, ...args], {
      cwd: options.cwd ?? cwd,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

try {
  console.log("[1] the official spec");

  await check("the spec is valid, keeps four tools, and sets every feature and context source", () => {
    const parsed = HarnessSpecSchema.safeParse(MINIMAL_SPEC);
    assert.ok(parsed.success, parsed.error?.message);
    assert.deepEqual(MINIMAL_SPEC.tools?.include, MINIMAL_TOOLS);
    assert.equal(MINIMAL_SPEC.prompt?.identity, MINIMAL_IDENTITY);
    assert.ok(MINIMAL_IDENTITY.length < 300, "the identity is short");
    for (const key of ["agentMd", "memory", "environment", "gitStatus", "skills", "agents"]) {
      assert.equal(typeof MINIMAL_SPEC.context?.[key as keyof typeof MINIMAL_SPEC.context], "boolean", key);
    }
    for (const key of [
      "agentTeams",
      "tasks",
      "autoModeClassifier",
      "toolSearch",
      "promptCaching",
      "experimentalBetas",
      "retryInterruptedStreams",
      "repeatedFailureLimit",
      "progressRecovery",
      "verificationReminderRounds",
      "planReminder",
      "coerceToolInput",
      "pairTruncatedCalls",
      "subagentMaxTurns",
    ]) {
      assert.notEqual(MINIMAL_SPEC.features?.[key as keyof typeof MINIMAL_SPEC.features], undefined, key);
    }
    for (const kind of ["permissions", "sandbox", "commands", "plugins", "model"] as const) {
      assert.equal(MINIMAL_SPEC[kind], undefined, `the preset leaves ${kind} to their own settings`);
    }
    assert.ok(Object.isFrozen(MINIMAL_SPEC) && Object.isFrozen(MINIMAL_SPEC.tools?.include));
  });

  await check("it resolves over default; its values come from the preset", async () => {
    const resolved = await resolveHarness({ cwd, name: "minimal" });
    assert.equal(resolved.name, "minimal");
    assert.deepEqual(resolved.chain, ["minimal"]);
    assert.deepEqual(
      resolved.issues.filter((issue) => issue.level === "error"),
      [],
    );
    const include = resolved.values["tools.include"]!;
    assert.deepEqual(include.value, MINIMAL_TOOLS);
    assert.deepEqual([include.source, include.detail], ["harness", "minimal (built-in)"]);
    assert.equal(resolved.values["context.memory"]?.value, false);
    assert.equal(resolved.values["features.toolSearch"]?.value, "off");
    assert.deepEqual(
      [resolved.values["permissions.mode"]?.source, resolved.values["permissions.mode"]?.value],
      ["built-in", "default"],
      "permissions keep their defaults",
    );
    for (const key of HARNESS_KEYS) {
      if (resolved.values[key.path]?.source === "harness") {
        assert.equal(resolved.values[key.path]?.detail, "minimal (built-in)", key.path);
      }
    }
  });

  await check("list, read, and export show the built-in minimal", async () => {
    const listing = await experimental.listHarnesses({ cwd });
    const minimal = listing.harnesses.find((agent) => agent.name === "minimal");
    assert.deepEqual(
      listing.harnesses.map((agent) => agent.name),
      ["default", "minimal"],
    );
    assert.equal(minimal?.builtIn, true);
    assert.equal(minimal?.defined, false);
    assert.equal(minimal?.extends, "default");
    assert.equal(minimal?.description, MINIMAL_SPEC.description);
    const read = await experimental.readHarness("minimal");
    assert.deepEqual(read.spec, {}, "nothing is stored for it");
    const exported = await experimental.exportHarness("minimal");
    assert.equal(exported.spec.description, MINIMAL_SPEC.description);
    assert.deepEqual((exported.spec.tools as { include: string[] }).include, MINIMAL_TOOLS);
    assert.deepEqual((exported.spec.prompt as { identity: unknown }).identity, { text: MINIMAL_IDENTITY });
    // The export resolves the same as an Agent of its own.
    const imported = await resolveHarness({ cwd, spec: exported.spec });
    const official = await resolveHarness({ cwd, name: "minimal" });
    assert.equal(imported.hash, official.hash);
  });

  console.log("\n[2] the user's changes");

  await check("harnesses.minimal stores only its changes and applies over the preset", async () => {
    const written = await experimental.writeHarness("minimal", {
      ...structuredClone(MINIMAL_SPEC),
      tools: { include: [...MINIMAL_TOOLS, "Grep"] },
      context: { ...MINIMAL_SPEC.context, gitStatus: true },
    });
    assert.deepEqual(written.spec, { tools: { include: [...MINIMAL_TOOLS, "Grep"] }, context: { gitStatus: true } });
    assert.deepEqual((await userSettings()).harnesses, { minimal: written.spec });
    const resolved = await resolveHarness({ cwd, name: "minimal" });
    assert.deepEqual(resolved.chain, ["minimal"], "the preset and the entry are one Agent");
    assert.deepEqual(
      [resolved.values["tools.include"]?.value, resolved.values["tools.include"]?.detail],
      [[...MINIMAL_TOOLS, "Grep"], "minimal"],
    );
    assert.deepEqual(
      [resolved.values["context.gitStatus"]?.value, resolved.values["context.gitStatus"]?.detail],
      [true, "minimal"],
    );
    assert.equal(resolved.values["context.memory"]?.detail, "minimal (built-in)", "the rest stays the preset's");
    const listed = (await experimental.listHarnesses({ cwd })).harnesses.find((agent) => agent.name === "minimal");
    assert.deepEqual([listed?.builtIn, listed?.defined], [true, true]);
  });

  await check("writing the shipped values or deleting the entry restores the preset", async () => {
    const same = await experimental.writeHarness("minimal", structuredClone(MINIMAL_SPEC));
    assert.equal(same.spec, null, "no change from the preset, so no entry");
    assert.equal((await userSettings()).harnesses, undefined);
    await experimental.writeHarness("minimal", { context: { gitStatus: true } });
    const deleted = await experimental.deleteHarness("minimal");
    assert.equal(deleted.deleted, true);
    assert.equal((await resolveHarness({ cwd, name: "minimal" })).values["context.gitStatus"]?.value, false);
    assert.equal((await experimental.deleteHarness("minimal")).deleted, false, "nothing left to delete");
  });

  await check(
    "harnesses.minimal extends nothing else, and the preset cannot be renamed or replaced by import",
    async () => {
      await assert.rejects(experimental.writeHarness("minimal", { extends: "default" }), (error: unknown) =>
        sdk.isAgentSdkError(error, "harness"),
      );
      await writeUserSettings({ harnesses: { minimal: { extends: "default" } } });
      const broken = await resolveHarness({ cwd, name: "minimal" });
      assert.ok(
        broken.issues.some((issue) => /harnesses\.minimal extends only the built-in minimal/.test(issue.message)),
      );
      await writeUserSettings();
      await assert.rejects(experimental.renameHarness("minimal", "small", { cwd }), (error: unknown) =>
        sdk.isAgentSdkError(error, "invalid_argument"),
      );
      await assert.rejects(experimental.renameHarness("small", "minimal", { cwd }), (error: unknown) =>
        sdk.isAgentSdkError(error),
      );
      const preview = await experimental.previewHarnessImport(
        { format: "easy-agent-harness", version: 1, name: "minimal", spec: {} },
        { cwd },
      );
      assert.equal(preview.exists, true);
    },
  );

  await check("user and project settings layer over minimal by the usual order", async () => {
    // A top-level user setting sits below the Agent: minimal's value wins.
    await writeUserSettings({ toolSearch: "on" });
    let resolved = await resolveHarness({ cwd, name: "minimal" });
    assert.equal(resolved.values["features.toolSearch"]?.value, "off");
    assert.ok(resolved.values["features.toolSearch"]?.contributions.some((item) => item.source === "user"));
    // Project settings of a trusted workspace sit above it, and policy above all.
    await mkdir(path.join(cwd, ".easy-agent"), { recursive: true });
    await writeFile(path.join(cwd, ".easy-agent", "settings.json"), JSON.stringify({ toolSearch: "auto" }));
    await trustProjectForSession(cwd);
    resolved = await resolveHarness({ cwd, name: "minimal" });
    assert.deepEqual(
      [resolved.values["features.toolSearch"]?.value, resolved.values["features.toolSearch"]?.source],
      ["auto", "project"],
    );
    // An untrusted workspace's project settings are ignored.
    await mkdir(path.join(untrustedCwd, ".easy-agent"), { recursive: true });
    await writeFile(path.join(untrustedCwd, ".easy-agent", "settings.json"), JSON.stringify({ toolSearch: "auto" }));
    resolved = await resolveHarness({ cwd: untrustedCwd, name: "minimal" });
    assert.equal(resolved.values["features.toolSearch"]?.value, "off");
    await rm(path.join(cwd, ".easy-agent"), { recursive: true, force: true });
    await writeUserSettings();
  });

  console.log("\n[3] inheritance");

  await check("minimal sits over default: the user's changes to default apply where minimal sets nothing", async () => {
    await writeUserSettings({ harnesses: { default: { outputStyle: "Explanatory", context: { gitStatus: true } } } });
    const resolved = await resolveHarness({ cwd, name: "minimal" });
    assert.deepEqual(resolved.chain, ["default", "minimal"]);
    assert.deepEqual(
      [resolved.values.outputStyle?.value, resolved.values.outputStyle?.detail],
      ["Explanatory", "default"],
    );
    assert.equal(resolved.values["context.gitStatus"]?.value, false, "a value minimal sets wins over default's");
    await writeUserSettings();
  });

  await check("an Agent in harnesses extends minimal and sees the user's changes to it", async () => {
    await writeUserSettings({
      harnesses: {
        lean: { extends: "minimal", tools: { exclude: ["Bash"] } },
        minimal: { context: { gitStatus: true } },
      },
    });
    const lean = await resolveHarness({ cwd, name: "lean" });
    assert.deepEqual(lean.chain, ["minimal", "lean"]);
    assert.deepEqual(lean.values["tools.include"]?.value, MINIMAL_TOOLS);
    assert.deepEqual(lean.values["tools.exclude"]?.value, ["Bash"]);
    assert.equal(lean.values["context.gitStatus"]?.value, true, "the user's change to minimal is inherited");
    const listed = (await experimental.listHarnesses({ cwd })).harnesses.find((agent) => agent.name === "minimal");
    assert.deepEqual(listed?.dependents, ["lean"]);
    // Restoring minimal is allowed while lean extends it.
    assert.equal((await experimental.deleteHarness("minimal")).deleted, true);
    assert.equal((await resolveHarness({ cwd, name: "lean" })).values["context.gitStatus"]?.value, false);
    await withRuntime({ harness: { name: "lean" } }, async (runtime) => {
      const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
      assert.deepEqual(session.getToolNames().sort(), ["Edit", "Read", "Write"]);
      await session.close();
    });
    await writeUserSettings();
  });

  await check("a defineHarness() definition over minimal keeps its own tools", async () => {
    const lookup = experimental.defineTool({
      name: "Lookup",
      description: "Look up a ticket.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      capabilities: {},
      readOnly: true,
      call: (input: { id: string }) => `ticket ${input.id}: open`,
    });
    const harness = experimental.defineHarness({ name: "tickets", extends: "minimal", tools: [lookup] });
    await withRuntime({ harness }, async (runtime) => {
      const resolved = await runtime.getHarness();
      assert.deepEqual(resolved.values["tools.include"]?.value, [...MINIMAL_TOOLS, "Lookup"]);
      const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      fixture.script([
        { kind: "tool", name: "Lookup", input: { id: "T-1" } },
        { kind: "text", text: "T-1 is open." },
      ]);
      await session.send("Is T-1 open?");
      assert.deepEqual(requestTools(-2), [...MINIMAL_TOOLS, "Lookup"]);
      assert.equal(contentOf(completed(events)[0]), "ticket T-1: open");
      await session.close();
    });
  });

  console.log("\n[4] sessions");

  let savedSession = "";
  await check("a multi-turn chat with tool calls and permission confirmation", async () => {
    await writeFile(path.join(cwd, "notes.txt"), "alpha\nbeta\n");
    await writeUserSettings({ deny: ["Bash(rm *)"] });
    await withRuntime({ harness: { name: "minimal" } }, async (runtime) => {
      const asked: string[] = [];
      const session = await runtime.createSession({
        model: FIXTURE_MODEL,
        handlers: {
          permission: (request) => {
            asked.push(request.toolName);
            return { decision: request.toolName === "Write" ? "allow_once" : "deny" };
          },
        },
      });
      savedSession = session.id;
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));

      fixture.requests.length = 0;
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "It lists alpha and beta." },
      ]);
      await session.send("What is in notes.txt?");
      assert.deepEqual(requestTools(0), MINIMAL_TOOLS, "the model is offered exactly four tools");
      assert.ok(requestSystem(0).includes(MINIMAL_IDENTITY.slice(0, 60)), "the short identity is sent");
      assert.ok(!/# Skills|sub-agent/i.test(requestSystem(0)), "no skill or sub-agent listing");
      assert.match(contentOf(completed(events)[0]), /alpha/);
      assert.deepEqual(asked, [], "a read runs without confirmation");

      fixture.script([
        {
          kind: "tool",
          name: "Write",
          input: { file_path: path.join(cwd, "todo.txt"), content: "ship it\n" },
        },
        { kind: "text", text: "Written." },
      ]);
      await session.send("Write todo.txt.");
      assert.deepEqual(asked, ["Write"], "a write asks first");
      assert.equal(await readFile(path.join(cwd, "todo.txt"), "utf8"), "ship it\n");

      fixture.script([
        { kind: "tool", name: "Bash", input: { command: "rm notes.txt" } },
        { kind: "tool", name: "Bash", input: { command: "touch made-by-bash.txt" } },
        { kind: "text", text: "Neither ran." },
      ]);
      await session.send("Clean up.");
      assert.ok(existsSync(path.join(cwd, "notes.txt")), "the deny rule still applies under minimal");
      assert.deepEqual(asked, ["Write", "Bash"], "the denied command never asked; the other one asked");
      assert.ok(!existsSync(path.join(cwd, "made-by-bash.txt")), "the declined command did not run");
      const messages = JSON.stringify(fixture.requests.at(-1)?.body.messages);
      assert.ok(messages.includes("What is in notes.txt?") && messages.includes("Write todo.txt."), "one conversation");
      await session.close();
    });
    await writeUserSettings();
  });

  await check("project settings of an untrusted workspace cannot allow a write under minimal", async () => {
    await mkdir(path.join(untrustedCwd, ".easy-agent"), { recursive: true });
    await writeFile(path.join(untrustedCwd, ".easy-agent", "settings.json"), JSON.stringify({ allow: ["Write"] }));
    await withRuntime({ cwd: untrustedCwd, harness: { name: "minimal" } }, async (runtime) => {
      const asked: string[] = [];
      const session = await runtime.createSession({
        model: FIXTURE_MODEL,
        persist: false,
        handlers: {
          permission: (request) => {
            asked.push(request.toolName);
            return { decision: "deny" };
          },
        },
      });
      fixture.script([
        { kind: "tool", name: "Write", input: { file_path: path.join(untrustedCwd, "x.txt"), content: "x" } },
        { kind: "text", text: "Declined." },
      ]);
      await session.send("Write x.txt.");
      assert.deepEqual(asked, ["Write"]);
      assert.ok(!existsSync(path.join(untrustedCwd, "x.txt")));
      await session.close();
    });
  });

  await check("a saved session records minimal and resumes with it", async () => {
    await withRuntime({}, async (runtime) => {
      assert.equal((await runtime.readSession(savedSession)).summary.harness.name, "minimal");
    });
    // The settings it was saved with, so the Agent resolves the same.
    await writeUserSettings({ deny: ["Bash(rm *)"] });
    await withRuntime({ harness: { session: savedSession } }, async (runtime) => {
      assert.equal((await runtime.getHarness()).name, "minimal");
      const session = await runtime.resumeSession(savedSession);
      assert.equal(session.harnessCheck?.status, "same");
      fixture.script([{ kind: "text", text: "Still here." }]);
      await session.send("Are you there?");
      assert.deepEqual(requestTools(), MINIMAL_TOOLS);
      await session.close();
    });
    await writeUserSettings();
    // Without the deny rule the settings differ, and the check says so.
    await withRuntime({ harness: { session: savedSession } }, async (runtime) => {
      const session = await runtime.resumeSession(savedSession, { persist: false });
      assert.equal(session.harnessCheck?.status, "changed");
      await session.close();
    });
  });

  console.log("\n[5] selection from every entry");

  await check("Headless --harness minimal runs it and the result names it", async () => {
    fixture.requests.length = 0;
    fixture.script([{ kind: "text", text: "Hello from minimal." }]);
    const run = await runCli(["-p", "Say hello.", "--harness", "minimal", "--output-format", "json"]);
    assert.equal(run.code, 0, run.stderr);
    const result = JSON.parse(run.stdout) as { result: string; harness: { name: string } };
    assert.equal(result.result, "Hello from minimal.");
    assert.equal(result.harness.name, "minimal");
    assert.deepEqual(requestTools(0), MINIMAL_TOOLS);
  });

  await check("eagent harness list and show name the built-in minimal", async () => {
    const list = await runCli(["harness", "list"]);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /minimal\s+built-in\n\s+Read, Write, Edit, and Bash/);
    const show = await runCli(["harness", "show", "minimal"]);
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /Agent: minimal \(built-in default → minimal\)/);
    assert.match(show.stdout, /include\s+\["Read","Write","Edit","Bash"\]\s+← Agent "minimal \(built-in\)"/);
  });

  await check("RPC initialize selects minimal; harness/list lists it for the desktop Agent list", async () => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_PATH, "--rpc"], {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const responses = new Map<number, Record<string, unknown>>();
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as { id?: number };
      if (typeof message.id === "number") responses.set(message.id, message);
    });
    let nextId = 1;
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      const id = nextId++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const deadline = Date.now() + 30_000;
      while (!responses.has(id)) {
        if (Date.now() > deadline) throw new Error(`no response to ${method}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const response = responses.get(id)!;
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result as Record<string, unknown>;
    };
    try {
      await call("initialize", { protocolVersion: 1, clientInfo: { name: "minimal" }, harness: { name: "minimal" } });
      assert.equal((await call("runtime/harness")).name, "minimal");
      const inventory = await call("runtime/inventory");
      const enabled = (inventory.tools as Array<{ name: string; enabled: boolean }>)
        .filter((tool) => tool.enabled)
        .map((tool) => tool.name);
      assert.deepEqual(enabled, MINIMAL_TOOLS);
      const listing = await call("harness/list");
      const minimal = (listing.harnesses as Array<Record<string, unknown>>).find((agent) => agent.name === "minimal");
      assert.deepEqual([minimal?.builtIn, minimal?.extends], [true, "default"]);
    } finally {
      child.stdin.end();
      child.kill();
    }
  });

  await check("the workspace's default Agent can be minimal", async () => {
    await trustProjectForSession(cwd);
    await experimental.setProjectHarness("minimal", { cwd });
    await withRuntime({}, async (runtime) => {
      const resolved = await runtime.getHarness();
      assert.equal(resolved.name, "minimal");
      assert.equal(resolved.selectedBy?.source, "local");
    });
    await experimental.setProjectHarness(null, { cwd });
    await withRuntime({}, async (runtime) => assert.equal((await runtime.getHarness()).name, "default"));
  });

  console.log("\n[6] goldens");

  const { getProjectPathInfo } = await import("../context/memory/memdir.js");
  const { getLocalDateString } = await import("../context/systemPrompt.js");
  const { projectKey } = await getProjectPathInfo(cwd);
  const replacements: Array<[string, string]> = [
    [projectKey, "<PROJECT_KEY>"],
    [cwd, "<CWD>"],
    [home, "<HOME>"],
    [root, "<TMP>"],
    [getLocalDateString(), "<DATE>"],
  ];
  const normalize = (value: string): string => {
    let out = value;
    for (const [from, to] of replacements) out = out.split(from).join(to);
    return out
      .replace(/<(?:CWD|HOME|TMP)>[^\s)"'`]*/g, (match) => match.replace(/\\/g, "/"))
      .replace(/(- Operating system: ).*/g, "$1<OS>");
  };

  let requestRecord = "";
  await check("the first request of a minimal session", async () => {
    await withRuntime({ harness: { name: "minimal" } }, async (runtime) => {
      const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
      fixture.requests.length = 0;
      fixture.script([{ kind: "text", text: "Done." }]);
      await session.send("List the files in src.");
      await session.close();
    });
    const body = fixture.requests[0]!.body as Record<string, unknown>;
    assert.deepEqual(
      (body.tools as Array<{ name: string }>).map((tool) => tool.name),
      MINIMAL_TOOLS,
    );
    const normalizeValue = (value: unknown): unknown => {
      if (typeof value === "string") return normalize(value);
      if (Array.isArray(value)) return value.map(normalizeValue);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeValue(item)]));
      }
      return value;
    };
    requestRecord = JSON.stringify(normalizeValue(body), null, 2);
  });

  let diffRecord = "";
  await check("the request comparison of default and minimal", async () => {
    await withRuntime({}, async (runtime) => {
      const diff = await runtime.diffHarness(
        { name: "default" },
        { name: "minimal" },
        { prompt: "List the files in src." },
      );
      const request = diff.request!;
      const byId = new Map(request.components.map((component) => [component.id, component]));
      assert.equal(byId.get("prompt_section:identity")?.change, "changed");
      for (const tool of ["Glob", "Grep", "WebFetch", "Agent", ...PLATFORM_TOOLS]) {
        assert.equal(byId.get(`tool:${tool}`)?.change, "removed", tool);
      }
      assert.ok(!byId.has("tool:Read") && !byId.has("tool:Bash"), "the kept tools are unchanged");
      const listed = request.components.reduce((sum, component) => sum + component.tokens, 0);
      assert.equal(listed, request.b.tokens.total - request.a.tokens.total);
      // Windows offers PowerShell under default; the rest is the same on every platform.
      const portable = {
        ...request,
        components: request.components.filter(
          (component) => !PLATFORM_TOOLS.some((tool) => component.id === `tool:${tool}`),
        ),
      };
      // A removed component's `tokens` is negative: take its size off the default side.
      const platformTokens = request.components
        .filter((component) => !portable.components.includes(component))
        .reduce((sum, component) => sum + component.tokens, 0);
      portable.a = {
        ...portable.a,
        components: portable.a.components - PLATFORM_TOOLS.length,
        tokens: {
          ...portable.a.tokens,
          tools: portable.a.tokens.tools + platformTokens,
          total: portable.a.tokens.total + platformTokens,
        },
      };
      diffRecord = normalize(formatRequestDiff(portable))
        // The part totals hold the environment section, so only the tools' difference is kept: the
        // system prompt's also holds the memory section, whose text names the memory directory.
        .replace(
          /^( {2}(?:system prompt|tools|messages|total))( +[\d,]+)( +[\d,]+)( +-?[\d,]+)/gm,
          (_all, label: string, a: string, b: string, change: string) =>
            `${label}${"<n>".padStart(a.length)}${"<n>".padStart(b.length)}${
              /tools|messages/.test(label) ? change : "<n>".padStart(change.length)
            }`,
        )
        .replace(/^( {2}- prompt_section:memory {2})[\d,]+ tokens/m, "$1<n> tokens");
    });
  });

  await check("both match the golden", async () => {
    const recording = [
      "# The first request of a minimal session (Anthropic body)",
      requestRecord,
      "",
      "# eagent harness diff default minimal --prompt 'List the files in src.'",
      diffRecord,
      "",
    ].join("\n");
    if (UPDATE) {
      await mkdir(path.dirname(GOLDEN_PATH), { recursive: true });
      await writeFile(GOLDEN_PATH, recording);
      console.log(`    [updated] ${path.relative(PROJECT_ROOT, GOLDEN_PATH)}`);
      return;
    }
    const golden = (await readFile(GOLDEN_PATH, "utf8").catch(() => "")).replace(/\r\n?/g, "\n");
    assert.ok(golden, `no golden at ${GOLDEN_PATH}; run with --update from known-good code`);
    if (recording !== golden) {
      const actual = recording.split("\n");
      const expected = golden.split("\n");
      const at = actual.findIndex((line, index) => line !== expected[index]);
      console.error(
        `golden ${at + 1}: ${JSON.stringify(expected[at])}\nactual ${at + 1}: ${JSON.stringify(actual[at])}`,
      );
      console.error("If the change is intentional, re-run with --update and explain it in the PR.");
    }
    assert.equal(recording, golden, "minimal goldens diverged");
  });

  console.log(`\nminimal: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
