/**
 * The default Agent's bounded context and its plan reminder.
 *
 * Project memory: files with the same content load once, as the file
 * nearest the working directory; within `context.agentMdMaxChars` the
 * nearest files are kept first, the first one that does not fit is cut at a
 * line break with a note, and the rest are named as not loaded. `/context`
 * and the inventory agree with the prompt.
 *
 * Git snapshot: a status longer than `context.gitStatusMaxChars` is cut to
 * whole lines and says how many paths there are; the branch and the latest
 * commit stay. A status too long to read is reported as a lower bound.
 *
 * Plan reminder, against the fixture model: after eight tool rounds without
 * a plan update while items are open, the next request carries a hidden
 * `[plan-reminder]` message that lists them, for TodoWrite and for the task
 * tools; a plan update resets the count, a finished plan needs no reminder,
 * and `features.planReminder: false` turns it off. On this proxy fixture
 * without ToolSearch, TodoWrite, TaskCreate and TaskUpdate are sent directly.
 *
 * Run: node --import tsx src/scripts/test-default-agent-context.ts
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-default-context-")));
const home = path.join(root, "home");
const outer = path.join(root, "outer");
const cwd = path.join(outer, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_)/.test(key)) {
    delete process.env[key];
  }
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture, fixtureProfile } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start();

const { fitAgentMdFiles, listAgentMdFiles } = await import("../context/agentMd.js");
const { boundedGitStatus, collectDynamicSections, getRuntimeEnvironmentContext, systemPromptLayout } = await import(
  "../context/systemPrompt.js"
);
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { formatPlanReminder, PLAN_REMINDER_PREFIX } = await import("../core/planReminder.js");
const { createAgentRuntime } = await import("../sdk/index.js");
type AgentRuntime = Awaited<ReturnType<typeof createAgentRuntime>>;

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

const file = (filePath: string, content: string, scope: "global" | "ancestor" | "project" = "project") => ({
  filePath,
  scope,
  excluded: false,
  content,
});

// ─── Project memory ────────────────────────────────────────────────────

console.log("Project memory");

await check("files within the budget load whole and in load order", () => {
  const files = [
    file("/g/AGENT.md", "global", "global"),
    file("/a/AGENTS.md", "outer"),
    file("/a/b/AGENTS.md", "inner"),
  ];
  const fit = fitAgentMdFiles(files, 1000);
  assert.deepEqual(
    fit.loaded.map((entry) => [entry.file.filePath, entry.content, entry.cut]),
    [
      ["/g/AGENT.md", "global", undefined],
      ["/a/AGENTS.md", "outer", undefined],
      ["/a/b/AGENTS.md", "inner", undefined],
    ],
  );
  assert.deepEqual(fit.duplicates, []);
  assert.deepEqual(fit.omitted, []);
});

await check("a file with the same content as a nearer one loads once, as the nearer one", () => {
  const files = [
    file("/a/AGENTS.md", "same rules"),
    file("/a/b/AGENTS.md", "other"),
    file("/a/b/AGENT.md", "same rules"),
  ];
  const fit = fitAgentMdFiles(files, 1000);
  assert.deepEqual(
    fit.loaded.map((entry) => entry.file.filePath),
    ["/a/b/AGENTS.md", "/a/b/AGENT.md"],
  );
  assert.deepEqual(
    fit.duplicates.map((entry) => [entry.file.filePath, entry.sameAs]),
    [["/a/AGENTS.md", "/a/b/AGENT.md"]],
  );
});

await check("over the budget, the nearest files stay, one is cut at a line, and the rest are left out", () => {
  const line = (n: number) => `rule ${String(n).padStart(3, "0")} ${"x".repeat(40)}`;
  const big = Array.from({ length: 40 }, (_, i) => line(i)).join("\n");
  const files = [
    file("/g/AGENT.md", "far ".repeat(200).trim(), "global"),
    file("/a/AGENTS.md", big, "ancestor"),
    file("/a/b/AGENTS.md", "near ".repeat(100).trim()),
  ];
  const nearLength = files[2]!.content.length;
  const fit = fitAgentMdFiles(files, nearLength + 1000);
  assert.deepEqual(
    fit.loaded.map((entry) => entry.file.filePath),
    ["/a/AGENTS.md", "/a/b/AGENTS.md"],
  );
  const cut = fit.loaded[0]!;
  assert.ok(cut.cut, "the ancestor file is cut");
  assert.equal(cut.cut.totalChars, big.length);
  assert.ok(cut.content.length <= 1000 && cut.content.length >= 900, `cut length ${cut.content.length}`);
  assert.ok(big.startsWith(cut.content), "the cut keeps the start");
  assert.match(cut.content, /x$/, "the cut ends at a whole line");
  assert.equal(fit.loaded[1]!.cut, undefined, "the nearest file stays whole");
  assert.deepEqual(
    fit.omitted.map((entry) => entry.filePath),
    ["/g/AGENT.md"],
  );
});

await check("a remainder too small to be useful leaves the file out instead of cutting it", () => {
  const fit = fitAgentMdFiles([file("/a/AGENTS.md", "a\n".repeat(500)), file("/a/b/AGENTS.md", "near")], 100);
  assert.deepEqual(
    fit.loaded.map((entry) => entry.file.filePath),
    ["/a/b/AGENTS.md"],
  );
  assert.deepEqual(
    fit.omitted.map((entry) => entry.filePath),
    ["/a/AGENTS.md"],
  );
});

await check("a file without a usable line break is cut at a space, or at the limit", () => {
  const words = "word ".repeat(400).trim();
  const [atSpace] = fitAgentMdFiles([file("/a/AGENTS.md", words)], 1003).loaded;
  assert.ok(atSpace?.cut && atSpace.content.length <= 1003 && atSpace.content.endsWith("word"), "cut at a space");
  const solid = "x".repeat(5000);
  const [atLimit] = fitAgentMdFiles([file("/a/AGENTS.md", solid)], 1000).loaded;
  assert.equal(atLimit?.content.length, 1000, "cut at the limit");
});

await check("a file that repeats a cut file is not counted as loaded", () => {
  const long = "rule line\n".repeat(200).trim();
  const fit = fitAgentMdFiles([file("/a/AGENTS.md", long, "ancestor"), file("/a/b/AGENTS.md", long)], 500);
  assert.ok(fit.loaded[0]?.cut, "the nearer copy is cut");
  assert.deepEqual(fit.duplicates, []);
  assert.deepEqual(
    fit.omitted.map((entry) => entry.filePath),
    ["/a/AGENTS.md"],
  );
});

const outerRules = Array.from({ length: 60 }, (_, i) => `- outer rule ${i}: ${"keep the build green ".repeat(3)}`).join(
  "\n",
);
await writeFile(path.join(outer, "AGENTS.md"), `# Outer rules\n\n${outerRules}\n`);
await writeFile(path.join(cwd, "AGENTS.md"), "# Project\n\nUse npm test.\n");
await writeFile(path.join(cwd, "AGENT.md"), "# Project\n\nUse npm test.\n");
const environment = { cwd, date: "2026-12-20", os: "test" };

await check("the prompt carries the fitted files, the cut note, and the left-out note", async () => {
  const sections = await collectDynamicSections({
    cwd,
    environment,
    harness: resolveSpec({ context: { agentMdMaxChars: 1200 } }),
  });
  const section = sections.find((entry) => entry.name === "agent_md")!;
  assert.equal(section.text.match(/Use npm test\./g)?.length, 1, "the duplicate loads once");
  assert.match(
    section.text,
    new RegExp(`# Source: ${path.join(cwd, "AGENT.md").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  assert.match(
    section.text,
    /\[Cut to fit the prompt: the first \d+ of \d+ characters are shown\. Files outside the working directory cannot be read with Read;/,
  );
  assert.match(
    section.text,
    /\[Loaded once because their content is the same as a file above: .*project.*AGENTS\.md\.\]/,
  );
  const layout = systemPromptLayout([], sections);
  const joined = layout.map((part) => part.text).join("");
  assert.ok(joined.includes(section.text), "the layout accounts for every byte");
  assert.ok(
    layout.some((part) => part.component === "prompt_section:agent_md" && part.text.startsWith("[Loaded once")),
    "the note belongs to the section",
  );
  assert.ok(
    layout.some(
      (part) => part.component === `rule:${path.join(outer, "AGENTS.md")}` && part.text.includes("[Cut to fit"),
    ),
    "the cut file keeps its own component",
  );

  const whole = await collectDynamicSections({ cwd, environment, harness: resolveSpec({}) });
  const wholeText = whole.find((entry) => entry.name === "agent_md")!.text;
  assert.match(wholeText, /outer rule 59/, "the default budget keeps these files whole");
  assert.doesNotMatch(wholeText, /Cut to fit|Not loaded/);
});

await check("files the budget cannot reach are named as not loaded", async () => {
  const sections = await collectDynamicSections({
    cwd,
    environment,
    harness: resolveSpec({ context: { agentMdMaxChars: 30 } }),
  });
  const text = sections.find((entry) => entry.name === "agent_md")!.text;
  assert.match(
    text,
    /\[Not loaded, to keep project memory within its size limit: .*outer.*AGENTS\.md\. Files outside the working directory cannot be read/,
  );
  assert.doesNotMatch(text, /outer rule/);
});

await check("the listed files are the ones on disk; fitting does not change what is listed", async () => {
  const listed = (await listAgentMdFiles(cwd)).filter((entry) => entry.filePath.startsWith(root));
  assert.equal(listed.length, 3);
});

// ─── Git snapshot ──────────────────────────────────────────────────────

console.log("Git snapshot");

await check("a short status is unchanged; a long one is cut to whole lines with the count", () => {
  assert.equal(boundedGitStatus("?? a.txt\n M b.txt", 100), "?? a.txt\n M b.txt");
  const status = Array.from({ length: 50 }, (_, i) => `?? file-${i}.txt`).join("\n");
  const cut = boundedGitStatus(status, 60);
  const lines = cut.split("\n");
  assert.equal(
    lines.at(-1),
    "(50 changed paths, 4 shown; the list is cut to fit the prompt. Run git status to see all of them.)",
  );
  assert.deepEqual(lines.slice(0, -1), ["?? file-0.txt", "?? file-1.txt", "?? file-2.txt", "?? file-3.txt"]);
  assert.match(boundedGitStatus(status, 5), /^\(50 changed paths, none shown;/);
  assert.match(boundedGitStatus("?? a.txt", 100, true), /^\?\? a\.txt\n\(more than 1 changed paths, 1 shown;/);
});

await check("the prompt keeps the branch and commit and cuts the file list to the Agent's budget", async () => {
  const git = (...args: string[]) => execFileAsync("git", args, { cwd });
  await git("init", "-q", "-b", "trunk");
  await git(
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "first commit",
  );
  await Promise.all(
    Array.from({ length: 300 }, (_, i) =>
      writeFile(path.join(cwd, `untracked-file-${String(i).padStart(3, "0")}.txt`), "x"),
    ),
  );
  const context = await getRuntimeEnvironmentContext(cwd);
  assert.equal(context.gitBranch, "trunk");
  assert.match(context.gitRecentCommit ?? "", /first commit$/);
  assert.ok((context.gitStatus ?? "").split("\n").length >= 300, "the snapshot holds the whole status");

  const sections = await collectDynamicSections({ cwd, environment: context, harness: resolveSpec({}) });
  const text = sections.find((entry) => entry.name === "environment")!.text;
  assert.match(text, /Git branch at session start: trunk/);
  assert.match(text, /Most recent commit at session start: \w+ first commit/);
  assert.match(text, /\(30\d changed paths, \d+ shown; the list is cut to fit the prompt\./);
  const listed = text.match(/untracked-file-/g)?.length ?? 0;
  assert.ok(listed > 0 && listed < 100, `listed ${listed}`);

  const wide = await collectDynamicSections({
    cwd,
    environment: context,
    harness: resolveSpec({ context: { gitStatusMaxChars: 100_000 } }),
  });
  const wideText = wide.find((entry) => entry.name === "environment")!.text;
  assert.equal(wideText.match(/untracked-file-/g)?.length, 300);
  assert.doesNotMatch(wideText, /cut to fit/);
  await rm(path.join(cwd, ".git"), { recursive: true, force: true });
  await Promise.all(
    Array.from({ length: 300 }, (_, i) =>
      rm(path.join(cwd, `untracked-file-${String(i).padStart(3, "0")}.txt`), { force: true }),
    ),
  );
});

// ─── Plan reminder ─────────────────────────────────────────────────────

console.log("Plan reminder");

await check("the reminder lists at most ten open items and counts the rest", () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ status: "pending", text: `step ${i}` }));
  const text = formatPlanReminder(items, "TodoWrite", 8);
  assert.ok(text.startsWith(`${PLAN_REMINDER_PREFIX}\n`));
  assert.match(text, /not been updated in the last 8 tool rounds/);
  assert.match(text, /- \[pending\] step 9\n- and 2 more\n/);
  assert.doesNotMatch(text, /step 10/);
  assert.match(text, /update it with TodoWrite/);
});

const userSettings = path.join(home, ".easy-agent", "settings.json");
await writeFile(
  userSettings,
  JSON.stringify({
    model: "fixture-model",
    models: { "fixture-model": fixtureProfile(fixture.baseURL) },
    harnesses: {
      todo: { features: { tasks: "todo" } },
      quiet: { features: { tasks: "todo", planReminder: false } },
    },
  }),
);
await writeFile(path.join(cwd, "notes.txt"), "notes\n");

async function start(name: string | undefined): Promise<AgentRuntime> {
  resetSettingsCache();
  return createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn() {}, error() {} },
    ...(name ? { harness: { name } } : {}),
  });
}

async function run(name: string | undefined, plan: Parameters<typeof fixture.script>[0], reads: number): Promise<void> {
  const runtime = await start(name);
  try {
    const session = await runtime.createSession({
      persist: false,
      handlers: { permission: () => ({ decision: "allow_once" }) },
    });
    fixture.requests.length = 0;
    fixture.script([
      ...plan,
      ...Array.from({ length: reads }, () => ({
        kind: "tool" as const,
        name: "Read",
        input: { file_path: "notes.txt" },
      })),
      { kind: "text", text: "done" },
    ]);
    await session.send("work through the plan");
    assert.equal(fixture.remaining(), 0, "every scripted reply was used");
    await session.close();
  } finally {
    await runtime.dispose();
  }
}

/** The plan reminders each request carries, as texts. */
const remindersIn = (request: { body: Record<string, unknown> }) =>
  ((request.body.messages as { content: unknown }[]) ?? []).flatMap((message) => {
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    return (blocks as { type: string; text?: string }[])
      .filter((block) => block.type === "text" && block.text?.startsWith(PLAN_REMINDER_PREFIX))
      .map((block) => block.text!);
  });
const toolNames = (request: { body: Record<string, unknown> }) =>
  ((request.body.tools as { name: string }[]) ?? []).map((tool) => tool.name);

const todoPlan = {
  kind: "tool" as const,
  name: "TodoWrite",
  input: {
    todos: [
      { content: "Read the notes", status: "in_progress", activeForm: "Reading the notes" },
      { content: "Summarize them", status: "pending", activeForm: "Summarizing them" },
    ],
  },
};

await check("eight rounds without a TodoWrite update bring one reminder that lists the open items", async () => {
  await run("todo", [todoPlan], 8);
  assert.ok(toolNames(fixture.requests[0]!).includes("TodoWrite"), "TodoWrite is sent with the first request");
  const counts = fixture.requests.map((request) => remindersIn(request).length);
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const [reminder] = remindersIn(fixture.requests.at(-1)!);
  assert.match(reminder!, /- \[in_progress\] Read the notes\n- \[pending\] Summarize them\n/);
  assert.match(reminder!, /update it with TodoWrite/);
});

await check("seven rounds bring none, and a plan update resets the count", async () => {
  await run("todo", [todoPlan], 7);
  assert.equal(fixture.requests.flatMap(remindersIn).length, 0);
  await run("todo", [todoPlan, { kind: "tool", name: "Read", input: { file_path: "notes.txt" } }, todoPlan], 7);
  assert.equal(fixture.requests.flatMap(remindersIn).length, 0);
});

await check("a finished plan needs no reminder", async () => {
  await run(
    "todo",
    [
      {
        kind: "tool",
        name: "TodoWrite",
        input: { todos: [{ content: "Read the notes", status: "completed", activeForm: "Reading the notes" }] },
      },
    ],
    9,
  );
  assert.equal(fixture.requests.flatMap(remindersIn).length, 0);
});

await check("features.planReminder: false turns the reminder off", async () => {
  await run("quiet", [todoPlan], 9);
  assert.equal(fixture.requests.flatMap(remindersIn).length, 0);
});

await check("with the task tools, the reminder lists open tasks by id, in id order", async () => {
  await run(
    undefined,
    [
      {
        kind: "tools",
        calls: Array.from({ length: 11 }, (_, i) => ({
          name: "TaskCreate",
          input: { subject: `Step ${i + 1}`, description: `Do step ${i + 1}.` },
        })),
      },
    ],
    8,
  );
  const tools = toolNames(fixture.requests[0]!);
  assert.ok(
    tools.includes("TaskCreate") && tools.includes("TaskUpdate"),
    "the task tools are sent with the first request",
  );
  const reminders = fixture.requests.flatMap(remindersIn);
  assert.equal(reminders.length, 1);
  const listed = [...reminders[0]!.matchAll(/^- \[pending\] #(\d+) /gm)].map((match) => Number(match[1]));
  assert.deepEqual(listed, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "open tasks in id order");
  assert.match(reminders[0]!, /\n- and 1 more\n/);
  assert.match(reminders[0]!, /update it with TaskUpdate/);
});

await fixture.close();
process.chdir(os.tmpdir());
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
console.log(`\nDefault Agent context: ${passed} passed, 0 failed.`);
