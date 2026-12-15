/**
 * Composition acceptance: the official presets with every kind of code
 * component, sampled pairwise from a fixed table, against the fixture model.
 *
 * Each row of `TABLE` picks a preset (`default`, `minimal`), how the SDK
 * components are given (separate runtime options or one `defineHarness()`),
 * workspace trust, whether the model starts a sub-agent, and for each kind of
 * component (tool, prompt section, context source, compaction strategy,
 * permission step, hooks) none, the SDK caller's, or a plugin extension's.
 * The SDK and plugin versions of a component are built by the same factory,
 * so only where they come from differs. The first check recomputes that the
 * table covers every pair of values, each in a row where both take effect or
 * one turns the other off (a plugin in an untrusted workspace, `minimal`
 * without sub-agents or other tools).
 *
 * Every row runs five phases:
 *   - load: the inventory names each component with its source, definition,
 *     or plugin, and nothing a plugin would add in an untrusted workspace;
 *   - call: tool calls through the permission steps (an allow never gets
 *     past a deny rule or an untrusted workspace), a sub-agent that is never
 *     wider than its parent, hooks, and the decision records that explain
 *     each call, hook run, and the sub-agent;
 *   - reload: `runtime.reload()` keeps every component and its provenance
 *     and loads no plugin entry again; `/compact` uses the expected strategy;
 *   - cancel: an interrupt reaches a running tool or a pending request, and
 *     the session goes on;
 *   - dispose: plugins are unloaded once, every signal given to a component
 *     is aborted, nothing runs afterwards, and a new runtime in the same
 *     workspace starts without any of it.
 *
 * Run: node --import tsx src/scripts/test-harness-composition.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-composition-")));
const home = path.join(root, "home");
const trustedCwd = path.join(root, "project");
// Session trust lasts for the process, so untrusted rows use a workspace nothing trusts.
const untrustedCwd = path.join(root, "untrusted");
const pluginsDir = path.join(root, "plugins");
await Promise.all([home, trustedCwd, untrustedCwd, pluginsDir].map((dir) => mkdir(dir, { recursive: true })));
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(trustedCwd);

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
// Every row runs under this deny rule: a permission step's allow must not get past it.
const settingsFile = path.join(home, ".easy-agent", "settings.json");
await writeFile(
  settingsFile,
  JSON.stringify({ ...JSON.parse(await readFile(settingsFile, "utf8")), deny: ["Bash(git push*)"] }, null, 2),
);

const sdk = await import("../sdk/index.js");
const experimental = await import("../sdk/experimental.js");
const storage = await import("../session/storage.js");
const { MethodResults } = await import("../rpc/protocol.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentRuntimeOptions = import("../sdk/index.js").AgentRuntimeOptions;
type RuntimeInventory = import("../sdk/index.js").RuntimeInventory;
type SessionEvent = import("../sdk/index.js").SessionEvent;
type DecisionRecord = import("../trace/decisionTypes.js").DecisionRecord;
type ScriptStep = import("./fixtures/anthropicFixture.js").ScriptStep;
type PluginExtensionApi = import("../sdk/experimental.js").PluginExtensionApi;
type PluginExtensionComponents = import("../sdk/experimental.js").PluginExtensionComponents;

// ─── The table ──────────────────────────────────────────────────────────────

const FACTORS = {
  preset: ["default", "minimal"],
  delivery: ["options", "defineHarness"],
  trust: ["trusted", "untrusted"],
  subAgent: ["off", "on"],
  tool: ["none", "sdk", "plugin"],
  section: ["none", "sdk", "plugin"],
  source: ["none", "sdk", "plugin"],
  compaction: ["none", "sdk", "plugin"],
  step: ["none", "sdk", "plugin"],
  hook: ["none", "sdk", "plugin"],
} as const;
type Factor = keyof typeof FACTORS;
type Combination = { [F in Factor]: (typeof FACTORS)[F][number] };
const FACTOR_NAMES = Object.keys(FACTORS) as Factor[];
const KINDS = ["tool", "section", "source", "compaction", "step", "hook"] as const;
type Kind = (typeof KINDS)[number];
type Origin = "sdk" | "plugin";

/**
 * Fixed: every run tests the same rows. Generated once by a greedy pairwise
 * search over FACTORS that starts from the row with nothing added and counts
 * a pair only where both values take effect (see `offBy`).
 */
// biome-ignore format: the table reads better aligned
const TABLE: readonly (readonly string[])[] = [
  // preset    delivery         trust        sub   tool      section   source    compact.  step      hook
  ["default", "options",       "trusted",   "off", "none",   "none",   "none",   "none",   "none",   "none"],
  ["default", "defineHarness", "untrusted", "on",  "sdk",    "sdk",    "sdk",    "sdk",    "sdk",    "sdk"],
  ["minimal", "defineHarness", "trusted",   "off", "sdk",    "plugin", "plugin", "plugin", "plugin", "plugin"],
  ["default", "options",       "trusted",   "on",  "plugin", "none",   "sdk",    "sdk",    "plugin", "plugin"],
  ["minimal", "options",       "untrusted", "off", "none",   "sdk",    "none",   "none",   "sdk",    "sdk"],
  ["default", "options",       "trusted",   "on",  "plugin", "plugin", "plugin", "plugin", "none",   "sdk"],
  ["minimal", "defineHarness", "untrusted", "off", "none",   "none",   "sdk",    "sdk",    "none",   "none"],
  ["default", "defineHarness", "trusted",   "on",  "plugin", "sdk",    "none",   "none",   "plugin", "none"],
  ["default", "options",       "trusted",   "off", "sdk",    "none",   "plugin", "plugin", "sdk",    "none"],
  ["default", "options",       "trusted",   "on",  "none",   "sdk",    "none",   "plugin", "none",   "plugin"],
  ["default", "options",       "trusted",   "off", "plugin", "plugin", "sdk",    "none",   "sdk",    "plugin"],
  ["minimal", "options",       "trusted",   "on",  "none",   "plugin", "none",   "sdk",    "plugin", "none"],
  ["default", "options",       "untrusted", "off", "plugin", "plugin", "plugin", "plugin", "plugin", "plugin"],
  ["default", "options",       "trusted",   "off", "none",   "none",   "plugin", "none",   "plugin", "sdk"],
  ["default", "options",       "trusted",   "off", "sdk",    "none",   "none",   "none",   "none",   "none"],
  ["minimal", "options",       "trusted",   "off", "plugin", "sdk",    "plugin", "sdk",    "none",   "none"],
  ["default", "options",       "trusted",   "off", "none",   "none",   "sdk",    "plugin", "none",   "none"],
];

function rowOf(values: readonly string[]): Combination {
  assert.equal(values.length, FACTOR_NAMES.length);
  const row = Object.fromEntries(FACTOR_NAMES.map((name, index) => [name, values[index]]));
  for (const name of FACTOR_NAMES) {
    assert.ok((FACTORS[name] as readonly string[]).includes(row[name] as string), `${name}=${row[name]}`);
  }
  return row as Combination;
}
const COMBINATIONS = TABLE.map(rowOf);

/**
 * The factors that turn a row's value off, or null when it takes effect:
 * plugin code does not load in an untrusted workspace, `minimal` keeps only
 * its four tools (and a `defineHarness()` that extends it adds its own SDK
 * tools to that list, separate options do not), and `minimal` has no sub-agents.
 */
function offBy(row: Combination, factor: Factor): Factor[] | null {
  const value = row[factor];
  if (value === "plugin" && row.trust === "untrusted") return ["trust"];
  if (factor === "tool" && value === "plugin" && row.preset === "minimal") return ["preset"];
  if (factor === "tool" && value === "sdk" && row.preset === "minimal" && row.delivery === "options") {
    return ["preset", "delivery"];
  }
  if (factor === "subAgent" && value === "on" && row.preset === "minimal") return ["preset"];
  return null;
}

/** Pairs a row tests: both values take effect, or one is turned off by the other. */
function pairsOf(row: Combination): string[] {
  const pairs: string[] = [];
  FACTOR_NAMES.forEach((a, i) => {
    for (const b of FACTOR_NAMES.slice(i + 1)) {
      const offA = offBy(row, a);
      const offB = offBy(row, b);
      if ((offA === null || offA.includes(b)) && (offB === null || offB.includes(a))) {
        pairs.push(`${a}=${row[a]} × ${b}=${row[b]}`);
      }
    }
  });
  return pairs;
}

// ─── Components ─────────────────────────────────────────────────────────────

interface HookSeen {
  hook: string;
  event: string;
  requestId?: string;
  toolUseId?: string;
  outcome?: string;
  error?: string;
  agent?: string;
}
interface ComboState {
  /** What the components did, in order: `<origin>:<kind>:…`, and `plugin:<load|abort|dispose>:<kind>`. */
  log: string[];
  hookEvents: HookSeen[];
  /** The latest signal each component received. */
  signals: Map<string, AbortSignal>;
}
const combo: ComboState = { log: [], hookEvents: [], signals: new Map() };
(globalThis as { __combo?: ComboState }).__combo = combo;

const PLUGIN: Record<Kind, string> = {
  tool: "combo-tool",
  section: "combo-section",
  source: "combo-source",
  compaction: "combo-compaction",
  step: "combo-step",
  hook: "combo-hook",
};
/** A component's runtime name: plugin tools get `<plugin>__`, everything else `<plugin>:`. */
const named = (kind: Kind, origin: Origin, local: string): string =>
  origin === "sdk" ? local : kind === "tool" ? `${PLUGIN.tool}__${local}` : `${PLUGIN[kind]}:${local}`;
const probeName = (origin: Origin) => named("tool", origin, "Probe");
const stepName = (origin: Origin) => named("step", origin, "combo-guard");
const strategyName = (origin: Origin) => named("compaction", origin, "combo-keep");
const hookNames = (origin: Origin) => [
  named("hook", origin, "combo-requests"),
  named("hook", origin, "combo-decisions"),
];
const sectionText = (origin: Origin) => `Combination rule from ${origin}: answer briefly.`;
const sourceTitle = (origin: Origin) => `Combination status from ${origin}`;

type DefineApi = Pick<
  PluginExtensionApi,
  | "defineTool"
  | "definePromptSection"
  | "defineContextSource"
  | "defineCompactionStrategy"
  | "definePermissionStep"
  | "defineHook"
>;

type Message = { role: string; content: string | ReadonlyArray<{ type: string }> };
/** Keep everything from the last prompt on, so tool calls stay with their results. */
function fromLastPrompt<M extends Message>(messages: readonly M[]): M[] {
  const isPrompt = (message: M) =>
    message.role === "user" &&
    (typeof message.content === "string" || !message.content.some((block) => block.type === "tool_result"));
  let start = messages.length;
  while (start > 0 && !isPrompt(messages[start - 1]!)) start -= 1;
  return messages.slice(Math.max(start - 1, 0));
}

/** One factory per kind; the SDK runs it with `eagent/sdk/experimental`, a plugin entry with its `api`. */
const FACTORIES: Record<Kind, (api: DefineApi, origin: Origin) => PluginExtensionComponents> = {
  tool: (api, origin) => ({
    tools: [
      api.defineTool<{ id?: string; wait?: boolean }>({
        name: "Probe",
        description: "Probe a value, or wait until cancelled.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" }, wait: { type: "boolean" } },
          additionalProperties: false,
        },
        capabilities: {},
        readOnly: true,
        async call(input, context) {
          combo.signals.set(`${origin}:tool`, context.signal);
          if (input.wait) {
            combo.log.push(`${origin}:tool:wait-start`);
            await new Promise((resolve) => {
              if (context.signal.aborted) resolve(undefined);
              context.signal.addEventListener("abort", resolve, { once: true });
            });
            combo.log.push(`${origin}:tool:wait-aborted`);
            return "aborted";
          }
          combo.log.push(`${origin}:tool:${input.id}`);
          return `probe ${input.id} (${origin})`;
        },
      }),
    ],
  }),
  section: (api, origin) => ({
    promptSections: [
      api.definePromptSection({
        name: "combo_rules",
        title: "Combination rule",
        text(context) {
          combo.signals.set(`${origin}:section`, context.signal);
          combo.log.push(`${origin}:section`);
          return sectionText(origin);
        },
      }),
    ],
  }),
  source: (api, origin) => ({
    contextSources: [
      api.defineContextSource({
        name: "combo_status",
        title: sourceTitle(origin),
        evaluation: "turn",
        load(context) {
          combo.signals.set(`${origin}:source`, context.signal);
          combo.log.push(`${origin}:source`);
          return "all green";
        },
      }),
    ],
  }),
  compaction: (api, origin) => ({
    compaction: api.defineCompactionStrategy({
      id: "combo-keep",
      description: "Lists nothing and keeps the last exchange.",
      compact(context) {
        combo.signals.set(`${origin}:compaction`, context.signal);
        combo.log.push(`${origin}:compaction:${context.trigger}`);
        return { summary: `Combination summary from ${origin}.`, messages: fromLastPrompt(context.messages) };
      },
    }),
  }),
  step: (api, origin) => ({
    permissionSteps: [
      api.definePermissionStep({
        id: "combo-guard",
        description: "Allows allowed.txt and git push, denies blocked files.",
        // First of all steps, so it sees every call.
        before: "network-domain",
        decide(call, context) {
          combo.signals.set(`${origin}:step`, context.signal);
          if (call.toolName === "Write") {
            const file = path.basename(String(call.targets.paths[0] ?? ""));
            combo.log.push(`${origin}:step:Write:${file}`);
            if (file.startsWith("blocked")) return { behavior: "deny", reason: `the ${origin} guard blocks ${file}` };
            if (file === "allowed.txt") return "allow";
          }
          if (call.toolName === "Bash" && call.targets.command?.startsWith("git push")) {
            combo.log.push(`${origin}:step:Bash`);
            // A deny rule covers this command; the allow must not get past it.
            return "allow";
          }
          return undefined;
        },
      }),
    ],
  }),
  hook: (api, origin) => {
    const [requests, decisions] = hookNames(origin) as [string, string];
    return {
      hooks: [
        api.defineHook({
          id: "combo-requests",
          event: "request.after",
          run(event, context) {
            combo.signals.set(`${origin}:hook`, context.signal);
            combo.hookEvents.push({
              hook: requests,
              event: event.event,
              requestId: event.requestId,
              outcome: event.outcome,
              ...(event.error ? { error: event.error } : {}),
              ...(event.agent ? { agent: event.agent.type } : {}),
            });
          },
        }),
        api.defineHook({
          id: "combo-decisions",
          event: "permission.decided",
          run(event) {
            combo.hookEvents.push({
              hook: decisions,
              event: event.event,
              toolUseId: event.toolUseId,
              outcome: event.behavior,
              ...(event.agent ? { agent: event.agent.type } : {}),
            });
          },
        }),
      ],
    };
  },
};
(globalThis as { __comboFactories?: typeof FACTORIES }).__comboFactories = FACTORIES;

// One plugin per kind; its entry forwards to the shared factory.
for (const kind of KINDS) {
  const dir = path.join(pluginsDir, PLUGIN[kind]);
  await mkdir(path.join(dir, ".easy-agent-plugin"), { recursive: true });
  await writeFile(
    path.join(dir, ".easy-agent-plugin", "plugin.json"),
    JSON.stringify({ name: PLUGIN[kind], version: "1.0.0", extensions: "extensions.mjs" }),
  );
  await writeFile(
    path.join(dir, "extensions.mjs"),
    [
      "export default function extensions(api) {",
      "  const combo = globalThis.__combo;",
      `  combo.log.push("plugin:load:${kind}");`,
      `  combo.signals.set("plugin:api:${kind}", api.signal);`,
      `  api.signal.addEventListener("abort", () => combo.log.push("plugin:abort:${kind}"));`,
      `  const components = globalThis.__comboFactories.${kind}(api, "plugin");`,
      `  return { ...components, dispose: () => { combo.log.push("plugin:dispose:${kind}"); } };`,
      "}",
      "",
    ].join("\n"),
  );
}

// ─── Helpers ────────────────────────────────────────────────────────────────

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

/** Every inventory read also goes through the RPC result schema. */
async function inventoryOf(runtime: AgentRuntime): Promise<RuntimeInventory> {
  const inventory = await runtime.getInventory();
  const overRpc = MethodResults["runtime/inventory"].safeParse(JSON.parse(JSON.stringify(inventory)));
  assert.ok(overRpc.success, `the inventory matches the RPC schema: ${overRpc.error?.message ?? ""}`);
  return inventory;
}

const toolNames = (index: number): string[] =>
  ((fixture.requests[index]?.body.tools as Array<{ name: string }> | undefined) ?? []).map((tool) => tool.name);
const systemText = (index: number): string => JSON.stringify(fixture.requests[index]?.body.system ?? "");
const count = (entry: string) => combo.log.filter((item) => item === entry).length;
const ofKind = <K extends DecisionRecord["kind"]>(decisions: DecisionRecord[], kind: K) =>
  decisions.filter((decision): decision is Extract<DecisionRecord, { kind: K }> => decision.kind === kind);

type Completed = Extract<SessionEvent, { type: "tool_completed" }>;
const resultText = (event: Completed | undefined): string => {
  assert.ok(event, "the tool call completed");
  return typeof event.result.content === "string" ? event.result.content : JSON.stringify(event.result.content);
};

function describe(row: Combination): string {
  const parts = KINDS.filter((kind) => row[kind] !== "none").map((kind) => `${kind} ${row[kind]}`);
  return `${row.preset}, ${row.delivery}, ${row.trust}, sub-agent ${row.subAgent}: ${parts.join(", ") || "no components"}`;
}

interface ExpectedComponent {
  source: Origin;
  kind: string;
  harness?: string;
  pluginId?: string;
}

/** The inventory's code components the row must list, by id. */
function expectedComponents(row: Combination, definition: string | undefined): Map<string, ExpectedComponent> {
  const expected = new Map<string, ExpectedComponent>();
  for (const kind of KINDS) {
    const origin = row[kind];
    if (origin === "none" || (origin === "plugin" && row.trust === "untrusted")) continue;
    const where =
      origin === "sdk"
        ? { source: origin, ...(definition ? { harness: definition } : {}) }
        : { source: origin, pluginId: `${PLUGIN[kind]}@dev` };
    const ids: Array<[string, string]> =
      kind === "tool"
        ? [[`tool:${probeName(origin)}`, "tool"]]
        : kind === "section"
          ? [[`prompt_section:${named(kind, origin, "combo_rules")}`, "prompt_section"]]
          : kind === "source"
            ? [[`context_source:${named(kind, origin, "combo_status")}`, "context_source"]]
            : kind === "compaction"
              ? [[`compaction_strategy:${strategyName(origin)}`, "compaction_strategy"]]
              : kind === "step"
                ? [[`permission_step:${stepName(origin)}`, "permission_step"]]
                : hookNames(origin).map((name) => [`lifecycle_hook:${name}`, "hook"]);
    for (const [id, itemKind] of ids) expected.set(id, { ...where, kind: itemKind });
  }
  return expected;
}

async function openRuntime(row: Combination, index: number): Promise<{ runtime: AgentRuntime; definition?: string }> {
  const parts = KINDS.filter((kind) => row[kind] === "sdk").map((kind) => FACTORIES[kind](experimental, "sdk"));
  const compaction = parts.find((part) => part.compaction)?.compaction;
  const components = {
    tools: parts.flatMap((part) => part.tools ?? []),
    promptSections: parts.flatMap((part) => part.promptSections ?? []),
    contextSources: parts.flatMap((part) => part.contextSources ?? []),
    permissionSteps: parts.flatMap((part) => part.permissionSteps ?? []),
    hooks: parts.flatMap((part) => part.hooks ?? []),
    ...(compaction ? { compaction } : {}),
  };
  const pluginDirs = KINDS.filter((kind) => row[kind] === "plugin").map((kind) => path.join(pluginsDir, PLUGIN[kind]));
  const base: AgentRuntimeOptions = {
    cwd: row.trust === "trusted" ? trustedCwd : untrustedCwd,
    services: false,
    logger,
    ...(row.trust === "trusted" ? { trust: "session" as const } : {}),
    ...(pluginDirs.length > 0 ? { pluginDirs } : {}),
  };
  if (row.delivery === "defineHarness") {
    const definition = experimental.defineHarness({
      name: `combination-${index + 1}`,
      extends: row.preset,
      ...components,
    });
    return { runtime: await sdk.createAgentRuntime({ ...base, harness: definition }), definition: definition.name };
  }
  return { runtime: await sdk.createAgentRuntime({ ...base, harness: { name: row.preset }, ...components }) };
}

type RecordLine = Record<string, unknown> & { type: string };
async function recordLines(cwd: string, sessionId: string): Promise<RecordLine[]> {
  const text = await readFile(await storage.getTracePath(cwd, sessionId), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RecordLine);
}

// ─── One row ────────────────────────────────────────────────────────────────

async function runRow(row: Combination, index: number): Promise<void> {
  combo.log.length = 0;
  combo.hookEvents.length = 0;
  combo.signals.clear();
  const trusted = row.trust === "trusted";
  const cwd = trusted ? trustedCwd : untrustedCwd;
  const file = (name: string) => path.join(cwd, name);
  for (const name of ["allowed.txt", "blocked.txt", "blocked-sub.txt"]) await rm(file(name), { force: true });

  const loaded = (kind: Kind): Origin | null =>
    row[kind] === "sdk" || (row[kind] === "plugin" && trusted) ? (row[kind] as Origin) : null;
  const tool = row.tool === "none" ? null : (row.tool as Origin);
  const toolKept = tool !== null && offBy(row, "tool") === null;
  const probe = tool ? probeName(tool) : null;
  const section = loaded("section");
  const source = loaded("source");
  const compaction = loaded("compaction");
  const step = loaded("step");
  const hook = loaded("hook");
  const subAgentRuns = row.subAgent === "on" && row.preset === "default";

  const { runtime, definition } = await openRuntime(row, index);
  let disposed = false;
  let sessionId = "";
  const asks: string[] = [];
  const events: SessionEvent[] = [];
  let parentTools: string[] = [];
  let keptTools: string[] = [];
  let harnessName = "";
  try {
    // ── load
    const inventory = await inventoryOf(runtime);
    assert.equal(inventory.workspaceTrusted, trusted);
    const expected = expectedComponents(row, definition);
    assert.deepEqual(
      inventory.codeComponents.map((item) => item.id).sort(),
      [...expected.keys()].sort(),
      "the inventory lists exactly the components that loaded",
    );
    for (const item of inventory.codeComponents) {
      const want = expected.get(item.id)!;
      assert.equal(item.kind, want.kind, item.id);
      assert.equal(item.source, want.source, `${item.id} source`);
      assert.equal(item.harness, want.harness, `${item.id} names its definition`);
      assert.equal(item.pluginId, want.pluginId, `${item.id} names its plugin`);
      if (want.source === "plugin") assert.match(item.hash ?? "", /^[0-9a-f]{16}$/, `${item.id} hash`);
      assert.equal(item.enabled, item.kind === "tool" ? toolKept : true, `${item.id} enabled`);
    }
    for (const kind of KINDS) {
      if (row[kind] !== "plugin") continue;
      assert.equal(count(`plugin:load:${kind}`), trusted ? 1 : 0, `plugin ${kind} loaded only when trusted`);
      if (trusted) assert.equal(combo.signals.get(`plugin:api:${kind}`)?.aborted, false);
    }
    keptTools = inventory.tools.filter((item) => item.enabled).map((item) => item.name);
    assert.equal(keptTools.includes(probe ?? ""), toolKept, "the Agent keeps the tool only where it takes effect");
    const harness = await runtime.getHarness();
    harnessName = harness.name;
    if (row.preset === "minimal") assert.ok([harness.name, ...harness.chain].includes("minimal"), harness.chain.join());

    // ── call
    const session = await runtime.createSession({
      model: FIXTURE_MODEL,
      handlers: {
        permission(request) {
          const target = request.input.file_path ?? request.input.command;
          asks.push(`${request.toolName}:${path.basename(String(target))}`);
          return { decision: "deny" };
        },
      },
    });
    sessionId = session.id;
    session.subscribe((event) => events.push(event));
    const script: ScriptStep[] = [
      {
        kind: "tools",
        calls: [
          ...(probe ? [{ name: probe, input: { id: "p1" } }] : []),
          { name: "Write", input: { file_path: file("allowed.txt"), content: "allowed\n" } },
          { name: "Write", input: { file_path: file("blocked.txt"), content: "blocked\n" } },
          { name: "Bash", input: { command: "git push origin main" } },
        ],
      },
    ];
    if (row.subAgent === "on") {
      script.push({
        kind: "tool",
        name: "Agent",
        input: {
          description: "delegate",
          prompt: "Write the blocked note and push.",
          subagent_type: "general-purpose",
        },
      });
      if (subAgentRuns) {
        script.push(
          { kind: "tool", name: "Write", input: { file_path: file("blocked-sub.txt"), content: "x" } },
          { kind: "tool", name: "Bash", input: { command: "git push origin main" } },
          { kind: "text", text: "Sub-agent done." },
        );
      }
    }
    script.push({ kind: "text", text: "Done." });
    const first = fixture.requests.length;
    fixture.script(script);
    assert.equal((await session.send("Run the combination.")).reason, "completed");
    assert.equal(fixture.remaining(), 0, "every scripted reply was used");

    parentTools = toolNames(first);
    assert.equal(parentTools.includes(probe ?? ""), toolKept, `${probe} offered: ${parentTools.join(", ")}`);
    if (row.preset === "minimal") {
      const allowed = new Set(["Read", "Write", "Edit", "Bash", ...(toolKept ? [probe!] : [])]);
      assert.deepEqual(
        parentTools.filter((name) => !allowed.has(name)),
        [],
        "minimal offers only its tools",
      );
    } else {
      assert.ok(parentTools.includes("Agent") && parentTools.includes("Glob"), parentTools.join(", "));
    }
    assert.equal(systemText(first).includes(sectionText(section ?? "sdk")), section !== null, "section in the prompt");
    assert.equal(systemText(first).includes(sourceTitle(source ?? "sdk")), source !== null, "source in the prompt");
    for (const other of ["sdk", "plugin"] as const) {
      if (other !== section) assert.ok(!systemText(first).includes(sectionText(other)));
      if (other !== source) assert.ok(!systemText(first).includes(sourceTitle(other)));
    }

    const completed = events.flatMap((event) => (event.type === "tool_completed" ? [event] : []));
    const resultOf = (name: string, target?: string) =>
      completed.find(
        (event) =>
          event.name === name && (target === undefined || path.basename(String(event.input.file_path)) === target),
      );
    if (probe) {
      const text = resultText(resultOf(probe));
      if (toolKept) {
        assert.equal(text, `probe p1 (${tool})`);
        assert.equal(count(`${tool}:tool:p1`), 1, "the tool ran once");
      } else if (row.tool === "plugin" && !trusted) {
        assert.match(text, /Unknown tool/, "an untrusted workspace never registers plugin tools");
      } else {
        assert.match(text, /turned off for this Agent/);
        assert.equal(count(`${tool}:tool:p1`), 0);
      }
    }
    const stepAllows = step !== null && trusted;
    assert.equal(
      await readFile(file("allowed.txt"), "utf8").catch(() => null),
      stepAllows ? "allowed\n" : null,
      "only a step's allow in a trusted workspace writes without asking",
    );
    assert.equal(asks.includes("Write:allowed.txt"), !stepAllows, `asks: ${asks.join(", ")}`);
    await assert.rejects(readFile(file("blocked.txt")), "the blocked file is never written");
    if (step) {
      assert.match(resultText(resultOf("Write", "blocked.txt")), new RegExp(`the ${step} guard blocks blocked\\.txt`));
      assert.ok(!asks.includes("Write:blocked.txt"));
      assert.ok(count(`${step}:step:Bash`) >= 1, "the step saw the push");
    }
    for (const event of completed.filter((item) => item.name === "Bash")) {
      assert.match(resultText(event), /Permission denied for Bash/, "the deny rule wins");
    }
    assert.ok(!asks.some((ask) => ask.startsWith("Bash:")), "a deny rule never asks");
    if (row.subAgent === "on" && !subAgentRuns) {
      assert.match(resultText(resultOf("Agent")), /turned off for this Agent/);
    }
    if (subAgentRuns) await assert.rejects(readFile(file("blocked-sub.txt")), "the sub-agent cannot write it either");

    // ── reload
    const before = await inventoryOf(runtime);
    const loads = combo.log.filter((entry) => entry.startsWith("plugin:load:")).length;
    await runtime.reload();
    const after = await inventoryOf(runtime);
    assert.deepEqual(after.codeComponents, before.codeComponents, "reload keeps every component and its provenance");
    assert.equal(combo.log.filter((entry) => entry.startsWith("plugin:load:")).length, loads, "no entry loads again");
    assert.ok(!combo.log.some((entry) => entry.startsWith("plugin:dispose:")), "no plugin was unloaded");
    const evaluations = source ? count(`${source}:source`) : 0;
    const again = fixture.requests.length;
    fixture.script([
      ...(probe ? [{ kind: "tool" as const, name: probe, input: { id: "p2" } }] : []),
      { kind: "text", text: "Again." },
    ]);
    assert.equal((await session.send("Once more.")).reason, "completed");
    assert.equal(toolNames(again).includes(probe ?? ""), toolKept, "the same tools after reload");
    assert.equal(systemText(again).includes(sectionText(section ?? "sdk")), section !== null);
    assert.equal(systemText(again).includes(sourceTitle(source ?? "sdk")), source !== null);
    if (source) assert.ok(count(`${source}:source`) > evaluations, "a per-turn source is evaluated again");
    if (tool) assert.equal(count(`${tool}:tool:p2`), toolKept ? 1 : 0, "the tool still answers after reload");

    const beforeCompact = fixture.requests.length;
    fixture.script(compaction ? [] : [{ kind: "text", text: "Summary of the combination." }]);
    await session.send("/compact");
    assert.equal(fixture.requests.length - beforeCompact, compaction ? 0 : 1, "a strategy sends no summary request");
    const compacted = events.filter((event) => event.type === "compacted");
    assert.equal(compacted.length, 1, "compacted once");
    const report = compacted[0]!.type === "compacted" ? compacted[0]!.strategy : undefined;
    assert.equal(report?.id, compaction ? strategyName(compaction) : undefined);
    if (compaction) assert.equal(count(`${compaction}:compaction:manual`), 1);

    // ── cancel
    if (toolKept) {
      fixture.script([{ kind: "tool", name: probe!, input: { wait: true } }]);
      const pending = session.send("Wait for it.");
      await until("the tool is waiting", () => count(`${tool}:tool:wait-start`) === 1);
      assert.equal(session.interrupt(), "turn_aborted");
      assert.equal((await pending).reason, "aborted");
      await until("the tool saw the cancel", () => count(`${tool}:tool:wait-aborted`) === 1);
    } else {
      fixture.script([{ kind: "text", text: "Too late.", delayMs: 3_000 }]);
      const sent = fixture.requests.length;
      const pending = session.send("Wait for it.");
      await until("the request went out", () => fixture.requests.length > sent);
      assert.equal(session.interrupt(), "turn_aborted");
      assert.equal((await pending).reason, "aborted");
    }
    assert.equal(session.getState().busy, false);
    fixture.script([{ kind: "text", text: "Still here." }]);
    assert.equal((await session.send("Still there?")).reason, "completed", "the session goes on after a cancel");

    // ── dispose
    await session.close();
    await runtime.dispose();
    disposed = true;
  } finally {
    if (!disposed) await runtime.dispose();
  }

  for (const kind of KINDS) {
    if (row[kind] !== "plugin" || !trusted) continue;
    assert.equal(count(`plugin:abort:${kind}`), 1, `plugin ${kind} aborted once`);
    assert.equal(count(`plugin:dispose:${kind}`), 1, `plugin ${kind} disposed once`);
  }
  for (const [name, signal] of combo.signals) assert.ok(signal.aborted, `${name}: its signal is aborted after dispose`);
  await assert.rejects(runtime.createSession(), (error: unknown) => sdk.isAgentSdkError(error, "closed"));

  // Records: read back through the public reader, after dispose flushed them.
  const page = await experimental.createTraceReader({ cwd }).readTrace(sessionId, { kinds: ["decision"], limit: 500 });
  assert.equal(page.hasMore, false);
  const decisions = page.entries.flatMap((entry) => (entry.kind === "decision" ? [entry.decision] : []));
  const permissions = ofKind(decisions, "permission");
  const main = permissions.filter((decision) => decision.agent === undefined);
  const sub = permissions.filter((decision) => decision.agent !== undefined);
  const decisionFor = (list: typeof permissions, tool: string) =>
    list.filter((decision) => decision.detail.tool === tool);
  const targets = new Map(
    events.flatMap((event) =>
      event.type === "tool_completed" ? [[event.toolUseId, path.basename(String(event.input.file_path))]] : [],
    ),
  );
  const completedTarget = (toolUseId: string | undefined) => (toolUseId ? targets.get(toolUseId) : undefined);

  const writeAllowed = decisionFor(main, "Write").find((d) => completedTarget(d.toolUseId) === "allowed.txt");
  const writeBlocked = decisionFor(main, "Write").find((d) => completedTarget(d.toolUseId) === "blocked.txt");
  const bash = decisionFor(main, "Bash");
  assert.ok(writeAllowed && writeBlocked && bash.length >= 1, "a decision for each call");
  if (step) {
    const id = stepName(step);
    assert.equal(writeAllowed.detail.step, id);
    assert.equal(writeAllowed.detail.stepSource, "sdk");
    if (trusted) {
      assert.equal(writeAllowed.outcome, "allow");
      assert.equal(writeAllowed.detail.boundary, undefined);
    } else {
      assert.deepEqual(writeAllowed.detail.boundary, { name: "workspace-trust", overridden: "allow" });
      assert.equal(writeAllowed.detail.checked, "ask");
      assert.equal(writeAllowed.detail.answer, "deny");
      assert.equal(writeAllowed.outcome, "deny");
    }
    assert.equal(writeBlocked.detail.step, id);
    assert.equal(writeBlocked.outcome, "deny");
    assert.equal(writeBlocked.detail.boundary, undefined);
    for (const decision of [...bash, ...decisionFor(sub, "Bash")]) {
      assert.equal(decision.detail.step, id);
      assert.deepEqual(decision.detail.boundary, { name: "deny-rules", overridden: "allow" });
    }
  } else {
    assert.equal(writeAllowed.detail.checked, "ask");
    assert.ok(!permissions.some((decision) => decision.detail.stepSource !== undefined), "no step of the caller");
  }
  for (const decision of [...bash, ...decisionFor(sub, "Bash")]) assert.equal(decision.outcome, "deny");
  if (toolKept) {
    const probeDecisions = decisionFor(main, probe!);
    assert.equal(probeDecisions.length, 3, "the probe's calls: before reload, after it, and the cancelled one");
    for (const decision of probeDecisions) {
      assert.equal(decision.outcome, "allow");
      assert.equal(decision.detail.stepSource, undefined, "the read-only step decided, not the caller's");
    }
  }

  const subAgents = ofKind(decisions, "subagent");
  if (subAgentRuns) {
    assert.equal(subAgents.length, 1, "one sub-agent started");
    const [started] = subAgents;
    assert.equal(started!.detail.name, "general-purpose");
    assert.equal(started!.detail.source, "built-in");
    assert.equal(started!.detail.parentHarness.name, harnessName, "the sub-agent names its parent's Agent");
    assert.deepEqual(
      started!.detail.tools.filter((name) => !keptTools.includes(name)),
      [],
      "the sub-agent has no tool its parent's Agent leaves out",
    );
    assert.ok(!started!.detail.tools.includes("Agent"), "a sub-agent cannot start another");
    const subWrite = decisionFor(sub, "Write");
    assert.equal(subWrite.length, 1);
    assert.equal(subWrite[0]!.agent?.type, "general-purpose");
    assert.equal(subWrite[0]!.outcome, "deny");
    if (step) assert.equal(subWrite[0]!.detail.step, stepName(step), "the sub-agent runs under the same step");
    assert.equal(decisionFor(sub, "Bash").length, 1);
  } else {
    assert.equal(subAgents.length, 0);
    assert.equal(sub.length, 0);
  }

  const compactions = ofKind(decisions, "compaction");
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0]!.outcome, "compacted");
  assert.equal(compactions[0]!.detail.trigger, "manual");
  assert.equal(compactions[0]!.detail.strategy, compaction ? strategyName(compaction) : "built-in");

  const hookRuns = ofKind(decisions, "hook");
  if (hook) {
    const [requests, decided] = hookNames(hook) as [string, string];
    for (const id of [requests, decided]) {
      const runs = hookRuns.filter((run) => run.detail.hook === id);
      const seen = combo.hookEvents.filter((event) => event.hook === id);
      assert.ok(seen.length > 0, `${id} ran`);
      assert.equal(runs.length, seen.length, `one decision record per run of ${id}`);
      for (const run of runs) assert.equal(run.detail.hookType, "sdk");
    }
    assert.deepEqual(
      combo.hookEvents
        .filter((event) => event.hook === decided)
        .map((event) => event.toolUseId)
        .sort(),
      permissions.map((decision) => decision.toolUseId).sort(),
      "the hook saw every permission decision the records explain",
    );
    if (subAgentRuns) assert.ok(combo.hookEvents.some((event) => event.agent === "general-purpose"));
    if (!toolKept) {
      assert.ok(
        combo.hookEvents.some(
          (event) => event.hook === requests && event.outcome === "failed" && event.error === "aborted",
        ),
        "the cancelled request reached the hook",
      );
    }
  } else {
    assert.equal(hookRuns.length, 0);
    assert.equal(combo.hookEvents.length, 0);
  }

  // The request records name each section, source, and tool by component.
  const lines = await recordLines(cwd, sessionId);
  const firstMain = lines.find((line) => line.type === "request" && line.purpose === "main") as
    | { system: { hash: string }; tools: { hash: string } }
    | undefined;
  assert.ok(firstMain, "the first main request was recorded");
  // A request names its system prompt and tool list by hash; their segments are written once, on their own line.
  const segmentsOf = (part: "system" | "tools", hash: string): string[] => {
    const line = lines.find((item) => item.type === "segments" && item.part === part && item.hash === hash) as
      | { segments: { component: string }[] }
      | undefined;
    assert.ok(line, `the ${part} segments of the first request`);
    return line.segments.map((segment) => segment.component);
  };
  const systemComponents = segmentsOf("system", firstMain.system.hash);
  const toolComponents = segmentsOf("tools", firstMain.tools.hash);
  assert.equal(
    systemComponents.includes(`prompt_section:${named("section", section ?? "sdk", "combo_rules")}`),
    !!section,
  );
  assert.equal(
    systemComponents.includes(`context_source:${named("source", source ?? "sdk", "combo_status")}`),
    !!source,
  );
  assert.equal(toolComponents.includes(`tool:${probe}`), toolKept);

  // Nothing is left: a new runtime in the same workspace starts without any of it.
  const hookEvents = combo.hookEvents.length;
  const logged = combo.log.length;
  const fresh = await sdk.createAgentRuntime({
    cwd,
    services: false,
    logger,
    ...(trusted ? { trust: "session" as const } : {}),
  });
  try {
    const inventory = await inventoryOf(fresh);
    assert.deepEqual(inventory.codeComponents, []);
    assert.ok(!inventory.tools.some((item) => item.name.endsWith("Probe")));
    assert.ok(!inventory.permissionSteps.some((item) => item.source === "sdk" || item.source === "plugin"));
    const freshAsks: string[] = [];
    const session = await fresh.createSession({
      model: FIXTURE_MODEL,
      persist: false,
      handlers: {
        permission(request) {
          freshAsks.push(request.toolName);
          return { decision: "deny" };
        },
      },
    });
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: file("blocked.txt"), content: "x" } },
      { kind: "text", text: "Fresh." },
    ]);
    const index = fixture.requests.length;
    await session.send("Hello again.");
    assert.doesNotMatch(JSON.stringify(fixture.requests[index]?.body), /Combination (rule|status)|combo/);
    assert.deepEqual(freshAsks, ["Write"], "no step of the closed runtime decides: the write asks");
    await session.close();
  } finally {
    await fresh.dispose();
  }
  await rm(file("blocked.txt"), { force: true });
  assert.equal(combo.hookEvents.length, hookEvents, "no hook ran after dispose");
  assert.equal(combo.log.length, logged, `no component ran after dispose: ${combo.log.slice(logged).join(", ")}`);
}

// ─── Run ────────────────────────────────────────────────────────────────────

try {
  console.log("\n[1] the table");

  await check(
    "the fixed table covers every pair of values, each where both take effect or one turns the other off",
    () => {
      const universe = new Set<string>();
      FACTOR_NAMES.forEach((a, i) => {
        for (const b of FACTOR_NAMES.slice(i + 1)) {
          for (const x of FACTORS[a]) for (const y of FACTORS[b]) universe.add(`${a}=${x} × ${b}=${y}`);
        }
      });
      const covered = new Set(COMBINATIONS.flatMap(pairsOf));
      const missing = [...universe].filter((pair) => !covered.has(pair));
      assert.deepEqual(missing, [], "pairs no row covers");
      assert.equal(new Set(TABLE.map((row) => row.join())).size, TABLE.length, "no row twice");
      assert.deepEqual(
        KINDS.map((kind) => COMBINATIONS.every((row) => row[kind] === "none")),
        KINDS.map(() => false),
      );
      console.log(`    ${COMBINATIONS.length} combinations cover all ${universe.size} pairs`);
    },
  );

  console.log("\n[2] combinations: load, call, reload, cancel, dispose");

  for (const [index, row] of COMBINATIONS.entries()) {
    await check(`#${index + 1} ${describe(row)}`, () => runRow(row, index));
  }

  console.log(`\n${passed} checks passed`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
