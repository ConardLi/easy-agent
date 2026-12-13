/**
 * `defineHarness()` and the code components of plugin extensions.
 *
 * Drives real Agent turns against the scripted Anthropic fixture and checks:
 *   - definition validation, inheritance, and the frozen handle;
 *   - a runtime made from a definition: settings, tools (kept next to a base
 *     that lists its tools), prompt sections, context sources, permission
 *     steps, hooks, and a compaction strategy in one session, with their
 *     provenance in the inventory and `harness show`;
 *   - plugin extension entries: a full session, namespaces, load order and
 *     requirements, conflicts and failures that register nothing, reload
 *     with a changed entry, disposal, and unchanged entries kept;
 *   - trust: untrusted workspaces, entries that leave the plugin directory,
 *     project settings, the Agent's plugin selection, and sub-agents that
 *     keep only the tools they list.
 *
 * Run: node --import tsx src/scripts/test-sdk-harness.ts
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-sdk-harness-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
const outside = path.join(root, "outside");
await Promise.all([
  mkdir(path.join(home, ".easy-agent", "agents"), { recursive: true }),
  mkdir(cwd, { recursive: true }),
  mkdir(outside, { recursive: true }),
]);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
const settingsFile = path.join(home, ".easy-agent", "settings.json");
const baseSettings = JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;
async function writeUserSettings(extra: Record<string, unknown>): Promise<void> {
  await writeFile(settingsFile, JSON.stringify({ ...baseSettings, ...extra }, null, 2));
}
await writeUserSettings({ harnesses: { reader: { tools: { include: ["Read"] } } } });
// A sub-agent that lists only Read.
await writeFile(
  path.join(home, ".easy-agent", "agents", "reader.md"),
  ["---", 'name: "reader"', 'description: "Reads files"', 'tools: "Read"', "---", "Read files and report."].join("\n"),
);

const sdk = await import("../sdk/index.js");
const experimental = await import("../sdk/experimental.js");
const {
  defineCompactionStrategy,
  defineContextSource,
  defineHarness,
  defineHook,
  definePermissionStep,
  definePromptSection,
  defineTool,
} = experimental;
const { formatHarness } = await import("../harness/format.js");
const { listBuiltInComponents } = await import("../harness/components.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type SessionEvent = import("../sdk/index.js").SessionEvent;
type RuntimeInventory = import("../sdk/index.js").RuntimeInventory;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(label: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(5);
  }
}

const warnings: string[] = [];
const logger = {
  warn: (message: string) => warnings.push(message),
  error: (message: string) => warnings.push(message),
};

function harnessError(fn: () => unknown, ...fragments: RegExp[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error, "harness"), `expected code "harness", got ${String(error)}`);
    for (const fragment of fragments) assert.match((error as Error).message, fragment);
    return true;
  });
}

const requestText = (index = -1): string => JSON.stringify(fixture.requests.at(index)?.body ?? {});
const requestToolNames = (index = -1): string[] =>
  ((fixture.requests.at(index)?.body.tools as Array<{ name: string }>) ?? []).map((tool) => tool.name);
type Completed = Extract<SessionEvent, { type: "tool_completed" }>;
const completed = (events: SessionEvent[]): Completed[] =>
  events.flatMap((event) => (event.type === "tool_completed" ? [event] : []));
const resultText = (event: Completed | undefined): string => {
  assert.ok(event, "the tool call completed");
  return typeof event.result.content === "string" ? event.result.content : JSON.stringify(event.result.content);
};

// Session trust lasts for the process, so untrusted checks use a workspace nothing trusts.
const untrustedCwd = path.join(root, "untrusted");
await mkdir(untrustedCwd, { recursive: true });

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

async function run(runtime: AgentRuntime, prompt: string, steps: Parameters<typeof fixture.script>[0]) {
  const session = await runtime.createSession({
    model: FIXTURE_MODEL,
    persist: false,
    handlers: { permission: () => ({ decision: "allow_once" }) },
  });
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  fixture.script(steps);
  const result = await session.send(prompt);
  await session.close();
  return { result, events };
}

// ─── SDK components ─────────────────────────────────────────────────────────

const lookupCalls: string[] = [];
const lookup = defineTool<{ id: string }>({
  name: "Lookup",
  description: "Look up a ticket.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  capabilities: {},
  readOnly: true,
  call(input) {
    lookupCalls.push(input.id);
    return `ticket ${input.id}: open`;
  },
});
const lookupV2 = defineTool<{ id: string }>({
  name: "Lookup",
  description: "Look up a ticket, version two.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  capabilities: {},
  readOnly: true,
  call: (input) => `ticket ${input.id}: closed`,
});
const style = definePromptSection({ name: "team_style", text: "Answer in one short paragraph." });
const sprint = defineContextSource({ name: "sprint", title: "Current sprint", load: () => "Sprint 12: payments" });
const stepCalls: string[] = [];
const blockClosed = definePermissionStep({
  id: "block-closed",
  before: "read-only",
  decide(call) {
    stepCalls.push(call.toolName);
    return call.toolName === "Lookup" && call.input.id === "closed"
      ? { behavior: "deny", reason: "closed" }
      : undefined;
  },
});
const hookEvents: string[] = [];
const audit = defineHook({ id: "audit", event: "request.after", run: (event) => void hookEvents.push(event.event) });
const keepLast = defineCompactionStrategy({
  id: "keep-last",
  description: "Keeps the last message.",
  compact: (context) => ({ summary: "kept", messages: context.messages.slice(-1) }),
});

// ─── Plugin fixtures ────────────────────────────────────────────────────────

const pluginsDir = path.join(root, "plugins");
type Log = string[];
const pluginLog = (): Log => ((globalThis as { __easyAgentPluginLog?: Log }).__easyAgentPluginLog ??= []);

async function writePlugin(name: string, manifest: Record<string, unknown>, files: Record<string, string>) {
  const dir = path.join(pluginsDir, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(path.join(dir, ".easy-agent-plugin"), { recursive: true });
  await writeFile(path.join(dir, ".easy-agent-plugin", "plugin.json"), JSON.stringify({ name, ...manifest }));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return dir;
}

/** An extension entry for the demo plugin; `version` changes its text and so its hash. */
const demoEntry = (version: string) => `
const log = (globalThis.__easyAgentPluginLog ??= []);
export default function extensions(api) {
  log.push("load:${version}:" + api.plugin.id);
  api.signal.addEventListener("abort", () => log.push("abort:${version}"));
  return {
    tools: [
      api.defineTool({
        name: "echo",
        description: "Echo text.",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        capabilities: {},
        readOnly: true,
        call: (input) => "${version}:" + input.text,
      }),
    ],
    promptSections: [api.definePromptSection({ name: "notes", text: "Demo plugin notes ${version}.", after: "instructions" })],
    contextSources: [api.defineContextSource({ name: "status", title: "Demo status", load: () => "all green", after: "notes" })],
    permissionSteps: [
      api.definePermissionStep({
        id: "no-secrets",
        before: "read-only",
        decide: (call) =>
          call.toolName === "demo__echo" && call.input.text === "secret" ? { behavior: "deny", reason: "no secrets" } : undefined,
      }),
    ],
    hooks: [api.defineHook({ id: "audit", event: "request.after", run: (event) => { log.push("hook:" + event.event); } })],
    dispose: () => { log.push("dispose:${version}"); },
  };
}
`;
const demoDir = await writePlugin("demo", { extensions: "extensions.mjs" }, { "extensions.mjs": demoEntry("v1") });
const entryHash = async (dir: string, file = "extensions.mjs") =>
  createHash("sha256")
    .update(await readFile(path.join(dir, file)))
    .digest("hex")
    .slice(0, 16);

const { MethodResults } = await import("../rpc/protocol.js");
// Every inventory read here also goes through the RPC result schema, which is what `runtime/inventory` clients see.
const inventoryOf = async (runtime: AgentRuntime): Promise<RuntimeInventory> => {
  const inventory = await runtime.getInventory();
  const overRpc = MethodResults["runtime/inventory"].safeParse(JSON.parse(JSON.stringify(inventory)));
  assert.ok(overRpc.success, `the inventory matches the RPC schema: ${overRpc.error?.message ?? ""}`);
  assert.deepEqual(overRpc.data.codeComponents, inventory.codeComponents, "RPC keeps every provenance field");
  return inventory;
};
const pluginItem = (inventory: RuntimeInventory, id: string) => inventory.plugins.find((item) => item.pluginId === id);
// `--plugin-dir` plugins are not installed, so the inventory's plugin list leaves them out; read their status directly.
const { pluginExtensionStatus } = await import("../plugins/extensions.js");
const statusOf = (id: string) => pluginExtensionStatus().get(id);
const pluginErrors = async (runtime: AgentRuntime, id: string) =>
  (await runtime.listPlugins()).errors.filter((error) => error.pluginId === id).map((error) => error.message);

try {
  console.log("\n[1] definitions");

  await check("a definition is validated and returned as a frozen handle with its components", () => {
    const harness = defineHarness({
      name: "notes-agent",
      description: "Notes",
      spec: { tools: { exclude: ["WebSearch"] }, context: { gitStatus: false } },
      modelRoles: { compaction: "fixture-model" },
      tools: [lookup],
      promptSections: [style],
      contextSources: [sprint],
      compaction: keepLast,
      permissionSteps: [blockClosed],
      hooks: [audit],
    });
    assert.equal(harness.name, "notes-agent");
    assert.equal(harness.extends, "default");
    assert.deepEqual(harness.spec, {
      model: { roles: { compaction: "fixture-model" } },
      tools: { exclude: ["WebSearch"] },
      context: { gitStatus: false },
    });
    assert.deepEqual(
      harness.tools.map((tool) => tool.name),
      ["Lookup"],
    );
    assert.equal(harness.compaction, keepLast);
    assert.ok(Object.isFrozen(harness) && Object.isFrozen(harness.spec) && Object.isFrozen(harness.tools));
    assert.ok(Object.isFrozen((harness.spec.tools as { exclude: string[] }).exclude));
  });

  await check("every problem of a definition is reported with code harness", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ name: "bad name" }, /name must use letters/],
      [{ name: "ok", extra: 1 }, /unknown field "extra"/],
      [{ name: "ok", spec: { tools: { inclde: [] } } }, /spec\.tools/],
      [{ name: "ok", extends: "default", spec: { extends: "default" } }, /set extends or spec\.extends, not both/],
      [{ name: "ok", extends: 42 }, /extends must be an Agent name or a value defineHarness\(\) returned/],
      [{ name: "ok", tools: [{ name: "Fake" }] }, /tools\[0\] was not created by defineTool\(\)/],
      [{ name: "ok", tools: [lookup, lookupV2] }, /tools has "lookup" twice/],
      [{ name: "ok", promptSections: [sprint] }, /promptSections\[0\] was not created by definePromptSection\(\)/],
      [{ name: "ok", compaction: {} }, /compaction was not created by defineCompactionStrategy\(\)/],
      [{ name: "ok", hooks: [audit, audit] }, /hooks has "audit" twice/],
      [{ name: "ok", modelRoles: { planner: "x" } }, /modelRoles\.planner is not a role/],
      [
        { name: "ok", modelRoles: { think: "a" }, spec: { model: { roles: { think: "b" } } } },
        /modelRoles\.think and spec\.model\.roles\.think are both set/,
      ],
    ];
    for (const [definition, expected] of cases) harnessError(() => defineHarness(definition as never), expected);
    harnessError(() => defineHarness(null as never), /the definition must be an object/);
  });

  await check("a definition that extends another inherits settings by key and replaces components by name", () => {
    const parent = defineHarness({
      name: "parent",
      extends: "reader",
      spec: { tools: { exclude: ["Glob"] }, context: { memory: false } },
      tools: [lookup],
      promptSections: [style],
      hooks: [audit],
      compaction: keepLast,
    });
    const child = defineHarness({
      name: "child",
      extends: parent,
      spec: { context: { memory: true, agents: false } },
      tools: [lookupV2],
    });
    assert.equal(child.extends, "reader", "the base Agent is the parent's");
    assert.deepEqual(child.spec, { tools: { exclude: ["Glob"] }, context: { memory: true, agents: false } });
    assert.equal(child.tools.length, 1);
    assert.equal(child.tools[0], lookupV2, "a tool with the same name replaces the inherited one");
    assert.deepEqual(child.promptSections, [style]);
    assert.deepEqual(child.hooks, [audit]);
    assert.equal(child.compaction, keepLast);
  });

  console.log("\n[2] a runtime from a definition");

  await check("an SDK definition runs a whole session with its settings and every kind of component", async () => {
    const harness = defineHarness({
      name: "notes-agent",
      spec: { tools: { exclude: ["WebSearch"] } },
      tools: [lookup],
      promptSections: [style],
      contextSources: [sprint],
      compaction: keepLast,
      permissionSteps: [blockClosed],
      hooks: [audit],
    });
    await withRuntime({ harness }, async (runtime) => {
      const { result, events } = await run(runtime, "Look up two tickets.", [
        { kind: "tool", name: "Lookup", input: { id: "42" } },
        { kind: "tool", name: "Lookup", input: { id: "closed" } },
        { kind: "text", text: "Done." },
      ]);
      assert.equal(result.reason, "completed");
      assert.match(resultText(completed(events)[0]), /ticket 42: open/);
      assert.match(resultText(completed(events)[1]), /Permission denied for Lookup: closed/);
      assert.deepEqual(lookupCalls, ["42"]);
      assert.deepEqual(stepCalls, ["Lookup", "Lookup"]);
      const tools = requestToolNames();
      assert.ok(tools.includes("Lookup") && tools.includes("Read") && !tools.includes("WebSearch"));
      assert.match(requestText(), /Answer in one short paragraph\./);
      assert.match(requestText(), /Current sprint:\\nSprint 12: payments/);
      await until("the hook saw every request", () => hookEvents.length === 3);

      const resolved = await runtime.getHarness();
      assert.equal(resolved.name, "(inline)");
      assert.deepEqual(resolved.chain, ["(inline)"]);
      assert.equal(resolved.values["tools.exclude"]?.source, "harness");

      const inventory = await inventoryOf(runtime);
      const byId = new Map(inventory.codeComponents.map((item) => [item.id, item]));
      for (const id of [
        "tool:Lookup",
        "prompt_section:team_style",
        "context_source:sprint",
        "compaction_strategy:keep-last",
        "permission_step:block-closed",
        "lifecycle_hook:audit",
      ]) {
        const item = byId.get(id);
        assert.ok(item, `${id} is listed`);
        assert.equal(item.source, "sdk");
        assert.equal(item.harness, "notes-agent", `${id} names its definition`);
        assert.equal(item.enabled, true);
      }
      assert.equal(byId.get("lifecycle_hook:audit")?.event, "request.after");
      assert.equal(inventory.tools.find((tool) => tool.name === "Lookup")?.harness, "notes-agent");
      assert.equal(inventory.permissionSteps.find((step) => step.name === "block-closed")?.harness, "notes-agent");

      // The runtime is the default scope, so module functions see its components.
      const text = formatHarness(resolved, listBuiltInComponents(resolved));
      assert.match(text, /Code components \(where each comes from\)/);
      assert.match(text, /tool:Lookup +sdk, defineHarness "notes-agent"/);
      assert.match(text, /lifecycle_hook:audit +sdk, defineHarness "notes-agent", on request\.after/);
    });
  });

  await check("tools a definition adds are kept when its base lists the tools it keeps", async () => {
    const harness = defineHarness({ name: "reader-plus", extends: "reader", tools: [lookup] });
    await withRuntime({ harness }, async (runtime) => {
      await run(runtime, "Hi", [{ kind: "text", text: "Hello." }]);
      assert.deepEqual(requestToolNames().sort(), ["Lookup", "Read"]);
      const resolved = await runtime.getHarness();
      assert.deepEqual(resolved.values["tools.include"]?.value, ["Read", "Lookup"]);
    });
    // Only code, nothing to resolve: the runtime selects the base by name.
    const plain = defineHarness({ name: "plain", extends: "reader", hooks: [audit] });
    await withRuntime({ harness: plain }, async (runtime) => {
      assert.equal((await runtime.getHarness()).name, "reader");
    });
  });

  await check("components of a definition and of the options combine; a conflict fails creation cleanly", async () => {
    const harness = defineHarness({ name: "base", tools: [lookup], compaction: keepLast });
    const other = defineTool({
      name: "Other",
      description: "x",
      inputSchema: { type: "object" },
      capabilities: {},
      call: () => "x",
    });
    await withRuntime(
      { harness: defineHarness({ name: "derived", extends: harness, hooks: [audit] }) },
      async (runtime) => {
        const byId = new Map((await inventoryOf(runtime)).codeComponents.map((item) => [item.id, item.harness]));
        assert.equal(byId.get("tool:Lookup"), "base", "an inherited component names the definition that lists it");
        assert.equal(byId.get("compaction_strategy:keep-last"), "base");
        assert.equal(byId.get("lifecycle_hook:audit"), "derived");
      },
    );
    await withRuntime({ harness, tools: [other] }, async (runtime) => {
      const inventory = await inventoryOf(runtime);
      assert.equal(inventory.tools.find((tool) => tool.name === "Lookup")?.harness, "base");
      const direct = inventory.tools.find((tool) => tool.name === "Other");
      assert.equal(direct?.source, "sdk");
      assert.equal(direct?.harness, undefined, "a tool given directly names no definition");
    });
    await assert.rejects(
      sdk.createAgentRuntime({ cwd, services: false, logger, harness, compaction: keepLast }),
      (error: unknown) => sdk.isAgentSdkError(error, "harness") && /both/i.test((error as Error).message),
    );
    await assert.rejects(
      sdk.createAgentRuntime({ cwd, services: false, logger, harness, tools: [lookupV2] }),
      (error: unknown) => sdk.isAgentSdkError(error, "tool") && /conflicts/.test((error as Error).message),
    );
    await assert.rejects(
      sdk.createAgentRuntime({
        cwd,
        services: false,
        logger,
        harness: defineHarness({ name: "x", extends: "nobody" }),
      }),
      (error: unknown) =>
        sdk.isAgentSdkError(error, "harness") && /no Agent named "nobody"/.test((error as Error).message),
    );
    // Nothing from the failed attempts stayed registered.
    await withRuntime({}, async (runtime) => {
      const inventory = await inventoryOf(runtime);
      assert.equal(inventory.codeComponents.length, 0);
      assert.ok(!inventory.tools.some((tool) => tool.name === "Lookup"));
    });
  });

  console.log("\n[3] plugin extensions");

  await check("a trusted plugin's extensions run a whole session under the plugin's names", async () => {
    pluginLog().length = 0;
    await withRuntime({ trust: "session", pluginDirs: [demoDir] }, async (runtime) => {
      assert.deepEqual(pluginLog(), ["load:v1:demo@dev"], "the entry loaded once");
      const { events } = await run(runtime, "Echo twice.", [
        { kind: "tool", name: "demo__echo", input: { text: "hi" } },
        { kind: "tool", name: "demo__echo", input: { text: "secret" } },
        { kind: "text", text: "Done." },
      ]);
      assert.equal(resultText(completed(events)[0]), "v1:hi");
      assert.match(resultText(completed(events)[1]), /Permission denied for demo__echo: no secrets/);
      assert.ok(requestToolNames().includes("demo__echo"));
      assert.match(requestText(), /Demo plugin notes v1\./);
      assert.match(requestText(), /Demo status:\\nall green/);
      await until(
        "the plugin's hook saw the requests",
        () => pluginLog().filter((e) => e.startsWith("hook:")).length >= 3,
      );

      const inventory = await inventoryOf(runtime);
      const entry = await realpath(path.join(demoDir, "extensions.mjs"));
      const hash = await entryHash(demoDir);
      assert.deepEqual(statusOf("demo@dev"), {
        entry,
        hash,
        loaded: true,
        components: [
          "tool:demo__echo",
          "prompt_section:demo:notes",
          "context_source:demo:status",
          "permission_step:demo:no-secrets",
          "lifecycle_hook:demo:audit",
        ],
      });
      for (const item of inventory.codeComponents) {
        assert.equal(item.source, "plugin");
        assert.equal(item.pluginId, "demo@dev");
        assert.equal(item.path, entry);
        assert.equal(item.hash, hash);
      }
      const tool = inventory.tools.find((item) => item.name === "demo__echo");
      assert.deepEqual([tool?.source, tool?.pluginId, tool?.hash], ["plugin", "demo@dev", hash]);
      const section = inventory.promptSections.find((item) => item.name === "demo:notes");
      assert.deepEqual([section?.source, section?.after], ["plugin", "instructions"]);
      const source = inventory.contextSources.find((item) => item.name === "demo:status");
      assert.deepEqual([source?.source, source?.after], ["plugin", "demo:notes"], "a local reference is namespaced");
      const step = inventory.permissionSteps.find((item) => item.name === "demo:no-secrets");
      assert.deepEqual([step?.source, step?.pluginId], ["plugin", "demo@dev"]);

      const resolved = await runtime.getHarness();
      const text = formatHarness(resolved, listBuiltInComponents(resolved));
      assert.match(text, new RegExp(`tool:demo__echo +plugin demo@dev, .*extensions\\.mjs, sha256 ${hash}`));
      assert.match(text, /plugin: tool:demo__echo/);
      assert.match(text, /demo:no-secrets \(plugin\)/);
    });
    assert.deepEqual(pluginLog().slice(-2), ["abort:v1", "dispose:v1"], "disposing the runtime unloads the plugin");
  });

  await check("reload keeps an unchanged entry, replaces a changed one, and disposes the old one", async () => {
    pluginLog().length = 0;
    await withRuntime({ trust: "session", pluginDirs: [demoDir] }, async (runtime) => {
      await runtime.reload();
      assert.deepEqual(pluginLog(), ["load:v1:demo@dev"], "an unchanged entry is not loaded again");
      await writeFile(path.join(demoDir, "extensions.mjs"), demoEntry("v2"));
      await runtime.reload();
      assert.deepEqual(pluginLog(), ["load:v1:demo@dev", "load:v2:demo@dev", "abort:v1", "dispose:v1"]);
      const { events } = await run(runtime, "Echo.", [
        { kind: "tool", name: "demo__echo", input: { text: "again" } },
        { kind: "text", text: "Done." },
      ]);
      assert.equal(resultText(completed(events)[0]), "v2:again", "the new closure answers");
      assert.match(requestText(), /Demo plugin notes v2\./);
      assert.doesNotMatch(requestText(), /notes v1/);
      assert.equal(statusOf("demo@dev")?.hash, await entryHash(demoDir));
    });
    await writeFile(path.join(demoDir, "extensions.mjs"), demoEntry("v1"));
  });

  await check("a plugin whose components cannot all register registers none of them", async () => {
    const broken = await writePlugin(
      "broken",
      { extensions: "ext.mjs" },
      {
        "ext.mjs": `
const log = (globalThis.__easyAgentPluginLog ??= []);
export default (api) => {
  api.signal.addEventListener("abort", () => log.push("abort:broken"));
  return {
    tools: [api.defineTool({ name: "ok", description: "x", inputSchema: { type: "object" }, capabilities: {}, call: () => "x" })],
    promptSections: [api.definePromptSection({ name: "lost", text: "x", after: "nowhere" })],
    dispose: () => { log.push("dispose:broken"); },
  };
};`,
      },
    );
    const throwing = await writePlugin(
      "throwing",
      { extensions: "ext.mjs" },
      { "ext.mjs": `throw new Error("cannot start");\nexport default () => ({});` },
    );
    const notAFunction = await writePlugin(
      "plainobject",
      { extensions: "ext.mjs" },
      { "ext.mjs": `export default { tools: [] };` },
    );
    const unknownKind = await writePlugin(
      "unknownkind",
      { extensions: "ext.mjs" },
      { "ext.mjs": `export default () => ({ skills: [] });` },
    );
    pluginLog().length = 0;
    await withRuntime(
      { trust: "session", pluginDirs: [demoDir, broken, throwing, notAFunction, unknownKind] },
      async (runtime) => {
        const inventory = await inventoryOf(runtime);
        assert.ok(!inventory.tools.some((tool) => tool.name === "broken__ok"), "the valid tool is not registered");
        assert.ok(
          inventory.tools.some((tool) => tool.name === "demo__echo"),
          "another plugin is unaffected",
        );
        const reasons = (id: string) => statusOf(id)?.reason ?? "";
        assert.match(reasons("broken@dev"), /after names no section: nowhere/);
        assert.match(reasons("throwing@dev"), /cannot start/);
        assert.match(reasons("plainobject@dev"), /default export must be a function/);
        assert.match(reasons("unknownkind@dev"), /unknown component kind "skills"/);
        for (const id of ["broken@dev", "throwing@dev", "plainobject@dev", "unknownkind@dev"]) {
          assert.equal(statusOf(id)?.loaded, false);
          assert.ok((await pluginErrors(runtime, id)).some((error) => error.startsWith("Extensions not loaded")));
        }
        assert.ok(pluginLog().includes("abort:broken") && pluginLog().includes("dispose:broken"), "it was unloaded");
      },
    );
    await Promise.all([broken, throwing, notAFunction, unknownKind].map((dir) => rm(dir, { recursive: true })));
  });

  await check("requirements order the plugins; conflicts and missing requirements are reported", async () => {
    const child = await writePlugin(
      "child",
      { extensions: { entry: "ext.mjs", requires: ["demo"] } },
      {
        "ext.mjs": `export default (api) => ({
  promptSections: [api.definePromptSection({ name: "more", text: "Child notes.", after: "demo:notes" })],
  permissionSteps: [api.definePermissionStep({ id: "watch", after: "demo:no-secrets", decide: () => undefined })],
});`,
      },
    );
    const sneaky = await writePlugin(
      "sneaky",
      { extensions: "ext.mjs" },
      {
        "ext.mjs": `export default (api) => ({
  promptSections: [api.definePromptSection({ name: "more", text: "x", after: "demo:notes" })],
});`,
      },
    );
    const strategyA = `export default (api) => ({ compaction: api.defineCompactionStrategy({ id: "short", compact: (c) => ({ summary: "s", messages: c.messages.slice(-1) }) }) });`;
    const compactA = await writePlugin("compacta", { extensions: "ext.mjs" }, { "ext.mjs": strategyA });
    const compactB = await writePlugin("compactb", { extensions: "ext.mjs" }, { "ext.mjs": strategyA });
    // child is listed first but loads after demo, which it requires.
    await withRuntime(
      { trust: "session", pluginDirs: [child, demoDir, sneaky, compactA, compactB] },
      async (runtime) => {
        const inventory = await inventoryOf(runtime);
        assert.equal(statusOf("child@dev")?.loaded, true, statusOf("child@dev")?.reason);
        const order = inventory.codeComponents.map((item) => item.id);
        assert.ok(order.indexOf("prompt_section:demo:notes") < order.indexOf("prompt_section:child:more"));
        assert.equal(inventory.promptSections.find((item) => item.name === "child:more")?.after, "demo:notes");
        assert.match(
          statusOf("sneaky@dev")?.reason ?? "",
          /names demo:notes of the plugin "demo", which this plugin does not list in requires/,
        );
        assert.equal(statusOf("compacta@dev")?.loaded, true);
        assert.match(statusOf("compactb@dev")?.reason ?? "", /compacta@dev already provides a compaction strategy/);
        assert.equal(
          inventory.codeComponents.find((item) => item.kind === "compaction_strategy")?.name,
          "compacta:short",
        );
      },
    );
    // Without demo, child's requirement is missing.
    await withRuntime({ trust: "session", pluginDirs: [child] }, async (runtime) => {
      void runtime;
      const reason = statusOf("child@dev")?.reason ?? "";
      assert.match(reason, /requires "demo", whose extensions are not available/);
    });
    // The SDK caller's strategy takes precedence over a plugin's, and an SDK name blocks a plugin's.
    const clash = defineTool({
      name: "demo__echo",
      description: "x",
      inputSchema: { type: "object" },
      capabilities: {},
      call: () => "sdk",
    });
    await withRuntime(
      { trust: "session", pluginDirs: [demoDir, compactA], compaction: keepLast, tools: [clash] },
      async (runtime) => {
        const inventory = await inventoryOf(runtime);
        const strategies = inventory.codeComponents.filter((item) => item.kind === "compaction_strategy");
        assert.deepEqual(
          strategies.map((item) => [item.name, item.enabled]),
          [
            ["keep-last", true],
            ["compacta:short", false],
          ],
        );
        assert.match(strategies[1]!.reason ?? "", /SDK caller's compaction strategy "keep-last" takes precedence/);
        assert.match(statusOf("demo@dev")?.reason ?? "", /"demo__echo" conflicts with another registered tool/);
      },
    );
    await Promise.all([child, sneaky, compactA, compactB].map((dir) => rm(dir, { recursive: true })));
  });

  console.log("\n[4] trust and boundaries");

  await check("an untrusted workspace does not load plugin extensions", async () => {
    pluginLog().length = 0;
    await withRuntime({ cwd: untrustedCwd, pluginDirs: [demoDir] }, async (runtime) => {
      const inventory = await inventoryOf(runtime);
      assert.equal(inventory.workspaceTrusted, false);
      assert.deepEqual(pluginLog(), [], "the entry was never imported");
      const extensions = statusOf("demo@dev");
      assert.equal(extensions?.loaded, false);
      assert.match(extensions?.reason ?? "", /untrusted workspace/);
      assert.equal(inventory.codeComponents.length, 0);
      assert.ok(!inventory.tools.some((tool) => tool.name === "demo__echo"));
    });
  });

  await check("an entry outside the plugin directory is rejected before anything is imported", async () => {
    await writeFile(path.join(outside, "ext.mjs"), demoEntry("outside"));
    const linked = await writePlugin("linked", { extensions: "lib/ext.mjs" }, {});
    await symlink(outside, path.join(linked, "lib"), process.platform === "win32" ? "junction" : "dir");
    const dotted = await writePlugin("dotted", { extensions: "../outside/ext.mjs" }, {});
    const notModule = await writePlugin("notmodule", { extensions: "ext.json" }, { "ext.json": "{}" });
    pluginLog().length = 0;
    await withRuntime({ trust: "session", pluginDirs: [linked, dotted, notModule] }, async (runtime) => {
      const inventory = await inventoryOf(runtime);
      assert.deepEqual(pluginLog(), [], "nothing was imported");
      assert.ok(
        (await pluginErrors(runtime, "linked@dev")).some((error) =>
          /rejected extensions entry lib\/ext\.mjs/.test(error),
        ),
      );
      assert.equal(statusOf("linked@dev"), undefined);
      assert.ok(
        (await runtime.listPlugins()).errors.some(
          (error) => error.pluginId === "dotted@dev" && /'\.\.' segments/.test(error.message),
        ),
        "a path with .. fails the manifest",
      );
      assert.ok(
        (await pluginErrors(runtime, "notmodule@dev")).some((error) => /must be a \.mjs or \.js file/.test(error)),
      );
      assert.equal(inventory.codeComponents.length, 0);
    });
    await Promise.all([linked, dotted, notModule].map((dir) => rm(dir, { recursive: true, force: true })));
  });

  await check("project settings cannot name a code entry", async () => {
    const marker = path.join(root, "project-entry-ran");
    await writeFile(
      path.join(outside, "project-ext.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export default () => ({});`,
    );
    await mkdir(path.join(cwd, ".easy-agent"), { recursive: true });
    await writeFile(
      path.join(cwd, ".easy-agent", "settings.json"),
      JSON.stringify({ extensions: path.join(outside, "project-ext.mjs") }),
    );
    await withRuntime({ trust: "session" }, async (runtime) => {
      assert.equal((await inventoryOf(runtime)).codeComponents.length, 0);
    });
    await assert.rejects(readFile(marker, "utf8"), "the module never ran");
    await rm(path.join(cwd, ".easy-agent"), { recursive: true });
  });

  await check("an Agent that leaves the plugin out does not load its extensions", async () => {
    pluginLog().length = 0;
    const harness = defineHarness({ name: "no-demo", spec: { plugins: { exclude: ["demo@dev"] } } });
    await withRuntime({ trust: "session", pluginDirs: [demoDir], harness }, async (runtime) => {
      void runtime;
      const extensions = statusOf("demo@dev");
      assert.equal(extensions?.loaded, false);
      assert.match(extensions?.reason ?? "", /plugins\.exclude/);
      assert.deepEqual(pluginLog(), []);
    });
  });

  await check("a sub-agent keeps only the tools its definition lists", async () => {
    await withRuntime({ trust: "session", pluginDirs: [demoDir] }, async (runtime) => {
      pluginLog().length = 0;
      const { events } = await run(runtime, "Delegate.", [
        { kind: "tool", name: "Agent", input: { description: "read", prompt: "Echo it", subagent_type: "reader" } },
        { kind: "tool", name: "demo__echo", input: { text: "from the sub-agent" } },
        { kind: "text", text: "sub-agent done" },
        { kind: "text", text: "Done." },
      ]);
      const subAgentRequest = fixture.requests.at(-2);
      const subTools = ((subAgentRequest?.body.tools as Array<{ name: string }>) ?? []).map((tool) => tool.name);
      assert.ok(!subTools.includes("demo__echo"), "the sub-agent is not offered the plugin's tool");
      assert.ok(
        completed(events).every((event) => !resultText(event).startsWith("v1:")),
        "the tool never ran",
      );
    });
  });

  await check("an installed plugin shows its extension entry, hash, and components in the inventory", async () => {
    const market = path.join(root, "market");
    await mkdir(path.join(market, ".easy-agent-plugin"), { recursive: true });
    await writeFile(
      path.join(market, ".easy-agent-plugin", "marketplace.json"),
      JSON.stringify({ name: "localmp", plugins: [{ name: "shipped", source: "./shipped" }] }),
    );
    await mkdir(path.join(market, "shipped", ".easy-agent-plugin"), { recursive: true });
    await writeFile(
      path.join(market, "shipped", ".easy-agent-plugin", "plugin.json"),
      JSON.stringify({ name: "shipped", version: "1.0.0", extensions: "ext.mjs" }),
    );
    await writeFile(
      path.join(market, "shipped", "ext.mjs"),
      `export default (api) => ({ hooks: [api.defineHook({ id: "seen", event: "session.end", run: () => {} })] });`,
    );
    const { addMarketplace } = await import("../plugins/marketplace.js");
    const { installPlugin, uninstallPlugin } = await import("../plugins/install.js");
    await addMarketplace({ kind: "local", path: market });
    await assert.rejects(
      () => installPlugin("shipped@localmp", "user", cwd),
      /confirmation required: shipped@localmp includes extension code \(ext\.mjs\)/,
      "installing code asks for the same confirmation as hooks and servers",
    );
    await installPlugin("shipped@localmp", "user", cwd, { allowExecutableComponents: true });
    try {
      const hash = await entryHash(path.join(market, "shipped"), "ext.mjs");
      await withRuntime({ trust: "session" }, async (runtime) => {
        const item = pluginItem(await inventoryOf(runtime), "shipped@localmp");
        assert.equal(item?.hasExecutableComponents, true, "code counts as an executable part");
        assert.equal(item?.extensions?.loaded, true);
        assert.equal(item?.extensions?.hash, hash);
        assert.deepEqual(item?.extensions?.components, ["lifecycle_hook:shipped:seen"]);
        assert.ok(item?.extensions?.entry.endsWith(`${path.sep}ext.mjs`));
      });
      await withRuntime({ cwd: untrustedCwd }, async (runtime) => {
        const item = pluginItem(await inventoryOf(runtime), "shipped@localmp");
        assert.equal(
          item?.extensions?.loaded,
          false,
          "a user-enabled plugin still loads no code in an untrusted workspace",
        );
      });
    } finally {
      await uninstallPlugin("shipped@localmp", { scope: "user", cwd });
    }
  });

  console.log(`\n${passed} checks passed`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
