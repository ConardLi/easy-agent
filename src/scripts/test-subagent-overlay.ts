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
  return text
    .replaceAll(root, "<root>")
    .replaceAll(root.replaceAll("\\", "\\\\"), "<root>")
    .replace(/duration: \d+ms/g, "duration: <ms>")
    .replace(/\r\n?/g, "\n");
}

interface SubAgentRun {
  /** Requests the sub-agent sent, in order. */
  requests: Array<Record<string, unknown>>;
  /** What the Agent tool returned to the parent. */
  result: string;
  isError: boolean;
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
  await withRuntime(options.runtime ?? {}, async (runtime) => {
    const session = await runtime.createSession({ permissionMode: options.mode ?? "auto" });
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
  return { requests, result, isError };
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

  console.log(`\nsub-agent overlay: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
