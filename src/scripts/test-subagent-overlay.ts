/**
 * Sub-agents as Harness overlays, against the fixture model.
 *
 *   [1] goldens: what Markdown sub-agent definitions (built-in, user,
 *       project) send to the model and return to the parent
 *       (`__golden__/subagent-overlay.golden.txt`). Normalized: temp paths,
 *       durations, platform-only tools.
 *
 * Update: node --import tsx src/scripts/test-subagent-overlay.ts --update
 * Run:    node --import tsx src/scripts/test-subagent-overlay.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const GOLDEN_PATH = path.join(import.meta.dirname, "__golden__", "subagent-overlay.golden.txt");
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");
const UPDATE = process.argv.includes("--update");

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-subagent-overlay-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([
  mkdir(path.join(home, ".easy-agent", "agents"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent", "agents"), { recursive: true }),
]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(cwd);

await writeFile(path.join(cwd, "notes.txt"), "notes\n");
await writeFile(
  path.join(cwd, ".easy-agent", "agents", "reviewer.md"),
  [
    "---",
    'name: "reviewer"',
    'description: "Reviews code."',
    'tools: "Grep,Read,Glob,NoSuchTool"',
    'model: "other-model"',
    "maxTurns: 3",
    'permissionMode: "plan"',
    'isolation: "worktree"',
    "---",
    "You review code. Report problems plainly.",
    "",
  ].join("\n"),
);
await writeFile(
  path.join(home, ".easy-agent", "agents", "helper.md"),
  [
    "---",
    "name: helper",
    "description: Helps with small edits.",
    "disallowedTools: [Write, Edit, MultiEdit]",
    "---",
    "You help with small tasks.",
    "",
  ].join("\n"),
);

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const { resetSettingsCache } = await import("../config/sources.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentRuntimeOptions = import("../sdk/index.js").AgentRuntimeOptions;
type ScriptStep = import("./fixtures/anthropicFixture.js").ScriptStep;

const userSettings = path.join(home, ".easy-agent", "settings.json");
const PLATFORM_TOOLS = process.platform === "win32" ? ["PowerShell"] : [];

async function setUserSettings(settings: Record<string, unknown> = {}): Promise<void> {
  await writeFile(
    userSettings,
    `${JSON.stringify(
      {
        model: FIXTURE_MODEL,
        toolSearch: "off",
        ...settings,
        models: {
          [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL),
          "other-model": fixtureProfile(fixture.baseURL, "other-model"),
          ...(settings.models as object | undefined),
        },
      },
      null,
      2,
    )}\n`,
  );
  resetSettingsCache();
}

async function withRuntime<T>(
  options: Partial<AgentRuntimeOptions>,
  fn: (runtime: AgentRuntime) => Promise<T>,
): Promise<T> {
  const runtime = await sdk.createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn() {}, error() {} },
    ...options,
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

function normalize(text: string): string {
  // Paths under the root use `/` on every platform, also where JSON escaped Windows' `\`.
  return text
    .replaceAll(root, "<root>")
    .replaceAll(root.replaceAll("\\", "\\\\"), "<root>")
    .replace(/<root>[^\s)"'`]*/g, (match) => match.replace(/\\\\/g, "/").replace(/\\/g, "/"))
    .replace(/duration: \d+ms/g, "duration: <ms>")
    .replace(/\r\n?/g, "\n");
}

interface SubAgentRun {
  /** Requests the sub-agent sent, in order. */
  requests: Array<Record<string, unknown>>;
  /** What the Agent tool returned to the parent. */
  result: string;
  isError: boolean;
  sessionId: string;
  /** Every request of the turn, the parent's first. */
  all: Array<Record<string, unknown>>;
}

/** One parent turn that calls the Agent tool with `input`; `sub` are the sub-agent's replies. */
async function runSubAgent(
  input: Record<string, unknown>,
  sub: ScriptStep[],
  options: { runtime?: Partial<AgentRuntimeOptions>; mode?: "default" | "auto" | "plan" } = {},
): Promise<SubAgentRun> {
  const start = fixture.requests.length;
  let result = "";
  let isError = false;
  let sessionId = "";
  await withRuntime(options.runtime ?? {}, async (runtime) => {
    const session = await runtime.createSession({
      permissionMode: options.mode ?? "auto",
      handlers: { permission: () => ({ decision: "deny" }) },
    });
    sessionId = session.id;
    session.subscribe((event) => {
      if (event.type === "tool_completed" && event.name === "Agent") {
        const content = event.result.content;
        result = typeof content === "string" ? content : JSON.stringify(content);
        isError = event.result.isError === true;
      }
    });
    fixture.script([
      { kind: "tool", name: "Agent", input: { description: "probe", ...input } },
      ...sub,
      { kind: "text", text: "Parent done." },
    ]);
    await session.send("Delegate this");
    await session.close();
  });
  const all = fixture.requests.slice(start);
  // The first and last requests are the parent's.
  const requests = all.slice(1, -1).map((request) => request.body);
  return { requests, result, isError, sessionId, all: all.map((request) => request.body) };
}

const toolNames = (body: Record<string, unknown>) =>
  ((body.tools as Array<{ name: string }> | undefined) ?? [])
    .map((tool) => tool.name)
    .filter((name) => !PLATFORM_TOOLS.includes(name));

function recordRun(title: string, run: SubAgentRun): string {
  const lines = [`## ${title}`];
  run.requests.forEach((body, index) => {
    lines.push(`### request ${index + 1}`);
    lines.push(`model: ${body.model}`);
    lines.push(`max_tokens: ${body.max_tokens}`);
    lines.push(`tools: ${toolNames(body).join(", ")}`);
    lines.push("system:");
    lines.push(JSON.stringify(body.system, null, 2));
    lines.push("messages:");
    lines.push(JSON.stringify(body.messages, null, 2));
  });
  lines.push(`### result${run.isError ? " (error)" : ""}`);
  lines.push(run.result);
  return normalize(lines.join("\n"));
}

const experimental = await import("../sdk/experimental.js");
const storage = await import("../session/storage.js");
const { flushRequestTraces } = await import("../trace/traceStore.js");
const { composeSubAgentHarness, overlayFromDefinition, findSubAgent } = await import("../agents/overlay.js");
const { selectionOffReason } = await import("../harness/selection.js");
const { pluginOffByAgent } = await import("../harness/resources.js");
const { MINIMAL_IDENTITY } = await import("../harness/presets.js");
type DecisionRecord = import("../trace/decisionTypes.js").DecisionRecord;
type RequestRecord = import("../trace/requestTrace.js").RequestRecord;
type Line = Record<string, unknown> & { type: string };

async function traceLines(sessionId: string): Promise<Line[]> {
  await flushRequestTraces();
  const text = await readFile(await storage.getTracePath(cwd, sessionId), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Line);
}
const decisionsOf = (lines: Line[]) =>
  lines.filter((line) => line.type === "decision").map((line) => line as unknown as DecisionRecord);
const requestsOf = (lines: Line[]) => lines.filter((line) => line.type === "request") as unknown as RequestRecord[];
const ofKind = <K extends DecisionRecord["kind"]>(decisions: DecisionRecord[], kind: K) =>
  decisions.filter((decision): decision is Extract<DecisionRecord, { kind: K }> => decision.kind === kind);
const systemText = (body: Record<string, unknown>) =>
  typeof body.system === "string"
    ? body.system
    : ((body.system as Array<{ text: string }> | undefined) ?? []).map((block) => block.text).join("\n\n");
/** The tool results of a request's last message, by tool name of the call before it. */
function toolResults(body: Record<string, unknown>): Array<{ name: string; isError: boolean; text: string }> {
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  const calls = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content as Array<{ type: string; id?: string; name?: string }>) {
      if (block.type === "tool_use") calls.set(block.id!, block.name!);
    }
  }
  const last = messages.at(-1)!;
  return ((last.content as Array<Record<string, unknown>>) ?? [])
    .filter((block) => block.type === "tool_result")
    .map((block) => ({
      name: calls.get(block.tool_use_id as string) ?? "?",
      isError: block.is_error === true,
      text: typeof block.content === "string" ? block.content : JSON.stringify(block.content),
    }));
}
async function waitForFixture(): Promise<void> {
  for (let wait = 0; wait < 200 && fixture.remaining() > 0; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}
function git(args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

const HARNESSES = {
  "reviewer-agent": {
    description: "Reviews with Read and Grep only.",
    model: { main: "other-model" },
    tools: { include: ["Read", "Grep"] },
    prompt: { identity: "You are the review Agent." },
    features: { maxTurns: 2 },
  },
  reviewer: { description: "The Agent named like the project's reviewer.", prompt: { identity: "Agent reviewer." } },
  parent: {
    tools: { exclude: ["Bash", "Echo"] },
    permissions: { deny: ["Edit"] },
    features: { autoModeClassifier: false },
    prompt: { sections: { probe: false } },
    plugins: { exclude: ["ghost@market"] },
    mcpServers: { exclude: ["private"] },
    skills: { exclude: ["secret-skill"] },
  },
  wide: {
    description: "Asks for more than its parent has.",
    tools: { include: ["Bash", "Read", "Echo", "Write", "Edit"] },
    permissions: { mode: "auto", allow: ["Bash(*)"], deny: ["Write"] },
    features: { autoModeClassifier: true, agentTeams: true },
    sandbox: { enabled: false },
    hooks: { enabled: false },
    plugins: { include: ["*"] },
    mcpServers: { include: ["private", "public"] },
    prompt: { sections: { probe: true } },
  },
  lister: { agents: { include: ["general-purpose", "reviewer-agent"] } },
  broken: { extends: "nowhere" },
  narrow: { agents: { exclude: ["minimal"] } },
};

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

try {
  await setUserSettings();

  console.log("\n[1] Markdown definitions (golden)");
  const records: string[] = [];

  await check("built-in general-purpose", async () => {
    const run = await runSubAgent({ prompt: "Say hi", subagent_type: "general-purpose" }, [
      { kind: "text", text: "hi" },
    ]);
    assert.equal(run.requests.length, 1);
    records.push(recordRun("general-purpose", run));
  });

  await check("built-in Explore, with a tool call", async () => {
    const run = await runSubAgent({ prompt: "Read the notes", subagent_type: "Explore" }, [
      { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
      { kind: "text", text: "The notes say notes." },
    ]);
    assert.equal(run.requests.length, 2);
    records.push(recordRun("Explore", run));
  });

  await check("project reviewer: tools, model, maxTurns, permissionMode, isolation", async () => {
    const run = await runSubAgent({ prompt: "Review it", subagent_type: "reviewer" }, [
      { kind: "text", text: "Looks fine." },
    ]);
    assert.equal(run.requests[0]!.model, "other-model");
    records.push(recordRun("reviewer (project)", run));
  });

  await check("user helper: disallowedTools", async () => {
    const run = await runSubAgent({ prompt: "Help", subagent_type: "helper" }, [{ kind: "text", text: "Helped." }]);
    assert.ok(!toolNames(run.requests[0]!).includes("Write"));
    records.push(recordRun("helper (user)", run));
  });

  await check("an unknown sub-agent type", async () => {
    const run = await runSubAgent({ prompt: "Help", subagent_type: "nobody" }, []);
    assert.equal(run.isError, true);
    records.push(recordRun("nobody", run));
  });

  await check("the Markdown goldens match", async () => {
    const recording = `${records.join("\n\n")}\n`;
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
    assert.equal(recording, golden, "Markdown sub-agent goldens diverged");
  });

  console.log("\n[2] Agents from harnesses");
  await setUserSettings({ harnesses: HARNESSES });

  await check("minimal runs as a sub-agent: its prompt and tools, a full conversation", async () => {
    const run = await runSubAgent({ prompt: "Read the notes", subagent_type: "minimal" }, [
      { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
      { kind: "text", text: "The notes say notes." },
    ]);
    assert.equal(run.isError, false, run.result);
    assert.equal(run.requests.length, 2);
    const first = run.requests[0]!;
    assert.ok(systemText(first).includes(MINIMAL_IDENTITY), "the Agent's identity");
    assert.ok(!systemText(first).includes("Available sub-agents"), "a sub-agent lists no sub-agents");
    // minimal keeps Bash on every platform, Windows included.
    assert.deepEqual(toolNames(first).sort(), ["Bash", "Edit", "Read", "Write"]);
    assert.deepEqual(
      toolResults(run.requests[1]!).map((result) => [result.name, result.isError]),
      [["Read", false]],
    );
    assert.match(run.result, /Sub-agent 'minimal' completed\.[\s\S]*The notes say notes\./);
    const [started] = ofKind(decisionsOf(await traceLines(run.sessionId)), "subagent");
    assert.equal(started?.detail.source, "harness");
    assert.equal(started?.detail.harness.name, "minimal");
  });

  await check("default runs as a sub-agent with the built-in identity", async () => {
    const run = await runSubAgent({ prompt: "Say hi", subagent_type: "default" }, [{ kind: "text", text: "hi" }]);
    assert.equal(run.isError, false, run.result);
    assert.ok(systemText(run.requests[0]!).includes("You are Easy Agent"));
    assert.ok(!toolNames(run.requests[0]!).includes("Agent"), "no Agent tool in a sub-agent");
  });

  await check("a user-defined Agent: its model, tools, identity, and turn limit", async () => {
    const run = await runSubAgent({ prompt: "Review", subagent_type: "reviewer-agent" }, [
      { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
      { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
      { kind: "text", text: "unused" },
    ]);
    const first = run.requests[0]!;
    assert.equal(first.model, "other-model");
    assert.deepEqual(toolNames(first), ["Read", "Grep"]);
    assert.ok(systemText(first).includes("You are the review Agent."));
    assert.equal(run.requests.length, 2, "features.maxTurns 2 stops it");
    assert.match(run.result, /stop reason: max_turns/);
  });

  await check("a Markdown definition wins over an Agent of the same name; harness: names the Agent", async () => {
    const markdown = await runSubAgent({ prompt: "Review", subagent_type: "reviewer" }, [{ kind: "text", text: "md" }]);
    assert.equal(systemText(markdown.requests[0]!), "You review code. Report problems plainly.");
    const agent = await runSubAgent({ prompt: "Review", subagent_type: "harness:reviewer" }, [
      { kind: "text", text: "agent" },
    ]);
    assert.ok(systemText(agent.requests[0]!).includes("Agent reviewer."));
    assert.match(agent.result, /Sub-agent 'reviewer' completed/);
    const [started] = ofKind(decisionsOf(await traceLines(agent.sessionId)), "subagent");
    assert.equal(started?.detail.source, "harness");
  });

  await check("agents.exclude leaves an Agent out; an Agent that does not resolve cannot run", async () => {
    const off = await runSubAgent({ prompt: "x", subagent_type: "minimal" }, [], {
      runtime: { harness: { name: "narrow" } },
    });
    assert.equal(off.isError, true);
    assert.match(off.result, /turned off for this Agent\. Left out by agents\.exclude/);
    const broken = await runSubAgent({ prompt: "x", subagent_type: "broken" }, []);
    assert.equal(broken.isError, true);
    assert.match(broken.result, /cannot run: Agent "broken" does not resolve: .*no Agent named "nowhere"/);
  });

  await check("an Agent is listed to the model only when agents.include names it", async () => {
    const listed = await runSubAgent(
      { prompt: "Say hi", subagent_type: "general-purpose" },
      [{ kind: "text", text: "hi" }],
      { runtime: { harness: { name: "lister" } } },
    );
    assert.ok(systemText(listed.all[0]!).includes("- reviewer-agent [agent]: Reviews with Read and Grep only."));
    assert.ok(!systemText(listed.all[0]!).includes("- Explore"), "include keeps only what it names");
    const plain = await runSubAgent({ prompt: "Say hi", subagent_type: "general-purpose" }, [
      { kind: "text", text: "hi" },
    ]);
    assert.ok(!systemText(plain.all[0]!).includes("[agent]"), "without include no Agent is listed");
  });

  console.log("\n[3] a sub-agent is never wider than its parent");
  let probeCalls = 0;
  const echo = experimental.defineTool({
    name: "Echo",
    description: "Echoes.",
    inputSchema: { type: "object", properties: {} },
    capabilities: {},
    readOnly: true,
    call: () => "echo",
  });
  const probe = experimental.definePromptSection({
    name: "probe",
    after: "environment",
    text: () => {
      probeCalls += 1;
      return "PROBE SECTION";
    },
  });
  const parentRuntime: Partial<AgentRuntimeOptions> = {
    harness: { name: "parent" },
    tools: [echo],
    promptSections: [probe],
  };
  await writeFile(path.join(root, "outside.txt"), "outside\n");

  await check("tools, rules, mode, directories, and code components stay within the parent's", async () => {
    const run = await runSubAgent(
      { prompt: "Try everything", subagent_type: "wide" },
      [
        {
          kind: "tools",
          calls: [
            { name: "Bash", input: { command: "echo hi" } },
            { name: "Echo", input: {} },
            { name: "Write", input: { file_path: path.join(cwd, "new.txt"), content: "x" } },
            { name: "Edit", input: { file_path: path.join(cwd, "notes.txt"), old_string: "notes", new_string: "n" } },
            { name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
            { name: "Read", input: { file_path: path.join(root, "outside.txt") } },
          ],
        },
        { kind: "text", text: "tried" },
      ],
      { runtime: parentRuntime, mode: "default" },
    );
    const first = run.requests[0]!;
    const tools = toolNames(first);
    assert.ok(!tools.includes("Bash") && !tools.includes("Echo"), "tools the parent leaves out");
    assert.deepEqual(tools, ["Read", "Write", "Edit"]);
    assert.ok(!systemText(first).includes("PROBE SECTION"), "a code section the parent turns off");
    assert.equal(probeCalls, 0, "and its function never runs");
    const results = toolResults(run.requests[1]!);
    const byName = (name: string) => results.filter((result) => result.name === name);
    assert.match(byName("Bash")[0]!.text, /turned off for this Agent\. Left out by the parent Agent "parent"/);
    assert.match(byName("Echo")[0]!.text, /turned off for this Agent\. Left out by the parent Agent "parent"/);
    assert.equal(byName("Write")[0]!.isError, true);
    assert.equal(byName("Edit")[0]!.isError, true);
    const reads = byName("Read");
    assert.equal(reads[0]!.isError, false);
    assert.match(reads[1]!.text, /outside the allowed roots/, "the parent's directories bound the sub-agent");
    assert.ok(!reads[1]!.text.includes(path.join(root, "home") + path.sep + "outside"), "no root added");

    const decisions = decisionsOf(await traceLines(run.sessionId));
    const [started] = ofKind(decisions, "subagent");
    assert.equal(started?.detail.permissionMode, "default", "auto is wider than the parent's default");
    const narrowed = started!.detail.narrowed.map((entry) => entry.key).sort();
    for (const key of [
      "features.agentTeams",
      "features.autoModeClassifier",
      "hooks.enabled",
      "permissions.allow",
      "permissions.mode",
      "plugins.exclude",
      "plugins.include",
      "prompt.sections.probe",
      "sandbox.enabled",
    ]) {
      assert.ok(narrowed.includes(key), `narrowed ${key}: ${narrowed.join(", ")}`);
    }
    assert.match(run.result, /Limited to the parent's: permissions\.mode: asked for "auto", runs with "default"/);
    const checked = (tool: string) => ofKind(decisions, "permission").find((decision) => decision.detail.tool === tool);
    assert.equal(checked("Write")?.detail.checked, "deny", "the sub-agent's own deny rule applies");
    assert.equal(checked("Write")?.detail.rule?.rule, "Write");
    assert.equal(checked("Write")?.agent?.type, "wide");
    assert.equal(checked("Edit")?.detail.checked, "deny", "the parent's deny rule applies");
  });

  await check("the limits per component: selection, plugins, rules, switches", async () => {
    await withRuntime(parentRuntime, async (runtime) => {
      const parent = await runtime.getHarness();
      const wide = await runtime.getHarness({ name: "wide" });
      const found = await findSubAgent("wide", cwd, parent);
      assert.ok("overlay" in found);
      const composed = composeSubAgentHarness({ ...found.overlay, base: wide }, parent, "default");
      const h = composed.harness;
      assert.match(selectionOffReason(h, "tools", "Bash")!, /Left out by the parent Agent "parent"/);
      assert.equal(selectionOffReason(h, "tools", "Read"), undefined);
      assert.match(selectionOffReason(h, "mcpServers", "private")!, /parent Agent/);
      assert.equal(selectionOffReason(h, "mcpServers", "public"), undefined);
      assert.match(selectionOffReason(h, "skills", "secret-skill")!, /parent Agent/);
      assert.ok(pluginOffByAgent("ghost@market", h), "a plugin the parent leaves out stays out");
      assert.equal(h.values["hooks.enabled"]!.value, true, "command hooks keep running");
      assert.equal(h.values["sandbox.enabled"]!.value, parent.values["sandbox.enabled"]!.value);
      assert.equal(h.values["features.autoModeClassifier"]!.value, false);
      assert.deepEqual(h.values["permissions.allow"]!.value, parent.values["permissions.allow"]!.value);
      assert.deepEqual(composed.addedRules.deny, ["Write"]);
      assert.deepEqual(h.values["permissions.deny"]!.value, ["Edit", "Write"]);
      assert.ok(Object.isFrozen(h) && Object.isFrozen(h.values));
      // A plan-mode definition stays in plan mode; a parent in plan mode caps everything at plan.
      const planned = composeSubAgentHarness({ ...found.overlay, base: wide, permissionMode: "plan" }, parent, "auto");
      assert.equal(planned.permissionMode, "plan");
      assert.equal(composeSubAgentHarness({ ...found.overlay, base: wide }, parent, "plan").permissionMode, "plan");
    });
  });

  await check("a Markdown permissionMode wider than the parent's runs at the parent's", async () => {
    await writeFile(
      path.join(cwd, ".easy-agent", "agents", "autopilot.md"),
      "---\nname: autopilot\ndescription: Runs on its own.\npermissionMode: auto\n---\nYou act alone.\n",
    );
    const run = await runSubAgent({ prompt: "Go", subagent_type: "autopilot" }, [{ kind: "text", text: "went" }], {
      mode: "default",
    });
    assert.match(run.result, /permissions\.mode: asked for "auto", runs with "default"/);
    const auto = await runSubAgent({ prompt: "Go", subagent_type: "autopilot" }, [{ kind: "text", text: "went" }]);
    assert.ok(!auto.result.includes("Limited to the parent's"), "no narrowing under an auto parent");
    const overlay = overlayFromDefinition({
      agentType: "x",
      whenToUse: "x",
      source: "project",
      tools: ["Read"],
      disallowedTools: ["Write"],
      model: "m",
      maxTurns: 4,
      permissionMode: "plan",
      isolation: "worktree",
      getSystemPrompt: () => "body",
    });
    assert.deepEqual(overlay.values, {
      "prompt.identity": { text: "body" },
      "tools.include": ["Read"],
      "tools.exclude": ["Write"],
      "model.main": "m",
      "features.maxTurns": 4,
      "permissions.mode": "plan",
    });
    assert.equal(overlay.isolation, "worktree");
    assert.equal(overlay.prompt, "identity");
  });

  console.log("\n[4] foreground, background, worktree, and teammate agree");
  await setUserSettings({ harnesses: { ...HARNESSES, default: { features: { agentTeams: true } } } });
  git(["init", "-q"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);

  const modes: Array<{ mode: string; sessionId: string }> = [];
  async function inMode(mode: string, steps: ScriptStep[]): Promise<void> {
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      modes.push({ mode, sessionId: session.id });
      fixture.script(steps);
      await session.send("Delegate this");
      await waitForFixture();
      await session.close();
    });
  }
  const call = (extra: Record<string, unknown>): ScriptStep => ({
    kind: "tool",
    name: "Agent",
    input: { description: "probe", prompt: "Help", subagent_type: "helper", ...extra },
  });
  const reply: ScriptStep = { kind: "text", text: "ok" };

  await check("each mode runs the sub-agent", async () => {
    await inMode("foreground", [call({}), reply, reply]);
    await inMode("background", [call({ run_in_background: true }), reply, reply]);
    await inMode("worktree", [call({ isolation: "worktree" }), reply, reply]);
    await inMode("teammate", [
      { kind: "tool", name: "TeamCreate", input: { team_name: "crew" } },
      call({ name: "aide", team_name: "crew" }),
      reply,
      reply,
    ]);
    assert.equal(fixture.remaining(), 0);
  });

  await check("the same harness, prompt, provenance, and request links in every mode", async () => {
    const seen = await Promise.all(
      modes.map(async ({ mode, sessionId }) => {
        const lines = await traceLines(sessionId);
        const [started] = ofKind(decisionsOf(lines), "subagent");
        assert.ok(started, `${mode}: a subagent decision`);
        const requests = requestsOf(lines);
        const sub = requests.filter((record) => record.purpose === "subagent");
        assert.ok(sub.length > 0, `${mode}: the sub-agent's requests are recorded`);
        for (const record of sub) assert.deepEqual(record.agent, started.agent, `${mode}: request names the sub-agent`);
        const caller = requests.find((record) => record.requestId === started.parentRequestId);
        assert.equal(caller?.purpose, "main", `${mode}: started by the parent's request`);
        assert.equal(sub[0]!.parentRequestId, started.parentRequestId, `${mode}: first request's parent`);
        return { mode, started };
      }),
    );
    const [first] = seen;
    for (const { mode, started } of seen) {
      assert.equal(started.detail.harness.hash, first!.started.detail.harness.hash, `${mode}: harness`);
      assert.deepEqual(started.detail.tools, first!.started.detail.tools, `${mode}: tools`);
      assert.equal(started.detail.source, "user");
      assert.equal(started.detail.file, path.join(home, ".easy-agent", "agents", "helper.md"));
    }
    assert.deepEqual(
      seen.map(({ started }) => [started.detail.run, started.detail.isolation]),
      [
        ["foreground", "none"],
        ["background", "none"],
        ["foreground", "worktree"],
        ["teammate", "none"],
      ],
    );
    const background = seen[1]!.started;
    assert.notEqual(background.agent!.id, `${background.agent!.type}`, "a background run uses its public id");
    const subSystems = fixture.requests
      .filter((request) => systemText(request.body) === "You help with small tasks.")
      .map((request) => request.body.system);
    assert.ok(subSystems.length >= 4);
    assert.ok(
      subSystems.every((system) => JSON.stringify(system) === JSON.stringify(subSystems[0])),
      "one prompt",
    );
  });

  console.log("\n[5] compaction and cancellation inside a sub-agent");

  await check("a sub-agent's compaction events, decision, and request name it", async () => {
    const events: Array<{ event: string; agent?: { type: string } }> = [];
    const hooks = (["compaction.before", "compaction.after"] as const).map((event) =>
      experimental.defineHook({
        id: `watch-${event.replace(".", "-")}`,
        event,
        run(payload) {
          events.push({ event: payload.event, ...(payload.agent ? { agent: payload.agent } : {}) });
        },
      }),
    );
    const tooLong: ScriptStep = { kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" };
    const run = await runSubAgent(
      { prompt: "Help", subagent_type: "helper" },
      [tooLong, { kind: "text", text: "<summary>earlier</summary>" }, { kind: "text", text: "helped" }],
      { runtime: { hooks } },
    );
    assert.match(run.result, /helped/);
    assert.deepEqual(
      events.map((event) => [event.event, event.agent?.type]),
      [
        ["compaction.before", "helper"],
        ["compaction.after", "helper"],
      ],
    );
    const lines = await traceLines(run.sessionId);
    const [compaction] = ofKind(decisionsOf(lines), "compaction");
    assert.equal(compaction?.agent?.type, "helper");
    const summary = requestsOf(lines).find((record) => record.purpose === "compaction");
    assert.equal(summary?.agent?.type, "helper", "the summary request names the sub-agent");
  });

  await check("interrupting the parent cancels a foreground sub-agent", async () => {
    let id = "";
    let turnMs = Number.POSITIVE_INFINITY;
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      fixture.script([call({}), { kind: "text", text: "late", delayMs: 5_000 }, reply]);
      const start = fixture.requests.length;
      const sentAt = performance.now();
      const pending = session.send("Delegate this");
      try {
        // tool_started announces the parent's tool call before the child exists.
        // Wait for the helper's own request while its delayed reply is still pending.
        const helperRequested = () =>
          fixture.requests.slice(start).some((request) => systemText(request.body) === "You help with small tasks.");
        while (!helperRequested()) {
          assert.ok(performance.now() - sentAt < 4_000, "timed out waiting for the foreground helper's request");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(session.interrupt(), "turn_aborted");
        assert.equal((await pending).reason, "aborted");
        turnMs = performance.now() - sentAt;
      } finally {
        await session.close();
      }
    });
    assert.ok(turnMs < 4_000, `the turn ended without waiting for the sub-agent (${turnMs} ms)`);
    fixture.script([]);
    const [subStarted] = ofKind(decisionsOf(await traceLines(id)), "subagent");
    assert.equal(subStarted?.detail.run, "foreground");
  });

  console.log(`\nsub-agent overlay: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
