/**
 * Several runtimes in one process: two workspaces with their own Agent,
 * `.env` credentials, model profile, and fixture model run side by side, and
 * nothing of one reaches the other or the process environment.
 *
 * Run: node --import tsx src/scripts/test-multi-runtime.ts
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "eagent-multi-runtime-")));
const home = path.join(root, "home");
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const name of Object.keys(process.env)) if (name.startsWith("MR_")) delete process.env[name];
const parentEnvironment = { ...process.env };

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const sdk = await import("../sdk/index.js");
const { defineTool, definePromptSection } = await import("../sdk/experimental.js");
const { runInScopeOf } = await import("../sdk/session.js");
const { isProjectTrusted } = await import("../config/globalState.js");
const { getFlagSettings } = await import("../config/sources.js");
const { getActivePlugins } = await import("../plugins/runtime.js");
const { getAdditionalAllowedRoots } = await import("../tools/pathUtils.js");
const { isSessionPersistenceEnabled } = await import("../session/storage.js");
type AgentSession = import("../sdk/index.js").AgentSession;
type SessionEvent = import("../sdk/index.js").SessionEvent;

const SECRETS = ["key-alpha", "key-beta", "mark-alpha", "mark-beta", "setting-beta"];
const quiet = { warn() {}, error() {} };

async function write(file: string, body: string | object): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof body === "string" ? body : JSON.stringify(body));
}

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  console.log(`✓ ${name}`);
}

/** `.env` values must never reach the process environment. */
function assertProcessClean(when: string): void {
  for (const name of ["MR_API_KEY", "MR_MARK", "MR_SETTING"]) {
    assert.equal(process.env[name], undefined, `${when}: process.env.${name}`);
  }
  const values = Object.values(process.env).join("\n");
  for (const secret of SECRETS) assert.ok(!values.includes(secret), `${when}: ${secret} in process.env`);
}

function record(session: AgentSession): SessionEvent[] {
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

function toolResult(events: SessionEvent[], name: string) {
  const completed = events.find((event) => event.type === "tool_completed" && event.name === name);
  assert.ok(completed?.type === "tool_completed", `${name} completed`);
  return completed.result;
}

const fixtures = { alpha: createAnthropicFixture(), beta: createAnthropicFixture() };
await Promise.all([fixtures.alpha.start(), fixtures.beta.start()]);
await write(path.join(home, ".easy-agent", "settings.json"), { toolSearch: "off" });

/** A workspace with its own `.env`, profile, skill, and plugin. */
async function workspace(label: "alpha" | "beta", extra: Record<string, unknown>) {
  const cwd = path.join(root, label);
  const plugin = path.join(root, `${label}-plugin`);
  await write(path.join(cwd, ".env"), `MR_API_KEY=key-${label}\nMR_MARK=mark-${label}\n`);
  await write(path.join(cwd, ".easy-agent", "settings.json"), {
    models: {
      [`mr-${label}`]: {
        protocol: "anthropic",
        model: FIXTURE_MODEL,
        baseURL: fixtures[label].baseURL,
        apiKey: "${MR_API_KEY}",
        capabilities: { contextWindow: 200_000, tools: true },
      },
    },
    ...extra,
  });
  await write(
    path.join(cwd, ".easy-agent", "skills", `${label}-skill`, "SKILL.md"),
    `---\nname: ${label}-skill\ndescription: ${label}\n---\n${label}`,
  );
  await write(path.join(plugin, ".easy-agent-plugin", "plugin.json"), { name: `${label}-plugin`, version: "1.0.0" });
  await write(
    path.join(plugin, "skills", `${label}-plugin-skill`, "SKILL.md"),
    `---\nname: ${label}-plugin-skill\ndescription: ${label}\n---\n${label}`,
  );
  return { cwd, plugin };
}

const extraAlpha = path.join(root, "alpha-extra");
await write(path.join(extraAlpha, "secret.txt"), "alpha-extra-content\n");
const alpha = await workspace("alpha", { additionalDirectories: [extraAlpha], cleanupPeriodDays: 0 });
const beta = await workspace("beta", { env: { MR_SETTING: "setting-beta" } });

const tool = (name: string) =>
  defineTool({
    name,
    description: `${name} tool.`,
    inputSchema: { type: "object", properties: {} },
    capabilities: {},
    readOnly: true,
    call: () => name,
  });

// Created concurrently, with different Agents and components.
const [runtimeA, runtimeB] = await Promise.all([
  sdk.createAgentRuntime({
    cwd: alpha.cwd,
    trust: "session",
    services: false,
    hardenPrivateData: false,
    logger: quiet,
    pluginDirs: [alpha.plugin],
    flagSettings: { maxTurns: 7 },
    harness: {
      spec: {
        extends: "minimal",
        tools: { include: ["Read", "Write", "Edit", "Bash", "AlphaTool"] },
        prompt: { identity: "You are agent Alpha." },
      },
    },
    tools: [tool("AlphaTool")],
    promptSections: [definePromptSection({ name: "alpha_rule", text: "Alpha rules apply." })],
  }),
  sdk.createAgentRuntime({
    cwd: beta.cwd,
    trust: "session",
    services: false,
    hardenPrivateData: false,
    logger: quiet,
    pluginDirs: [beta.plugin],
    tools: [tool("BetaTool")],
    promptSections: [definePromptSection({ name: "beta_rule", text: "Beta rules apply." })],
  }),
]);
const allow = { permission: () => ({ decision: "allow_once" as const }) };
const sessionA = await runtimeA.createSession({ model: "mr-alpha", handlers: allow });
const sessionB = await runtimeB.createSession({ model: "mr-beta", handlers: allow });

try {
  assertProcessClean("after startup");

  await check("concurrent turns reach their own fixture with their own key, tools, and prompt", async () => {
    fixtures.alpha.script([{ kind: "text", text: "alpha", delayMs: 50 }]);
    fixtures.beta.script([{ kind: "text", text: "beta", delayMs: 50 }]);
    const [a, b] = await Promise.all([sessionA.send("Hello alpha."), sessionB.send("Hello beta.")]);
    assert.equal(a.reason, "completed");
    assert.equal(b.reason, "completed");
    for (const [label, other] of [
      ["alpha", "beta"],
      ["beta", "alpha"],
    ] as const) {
      const requests = fixtures[label].requests;
      assert.equal(requests.length, 1, `${label} fixture got one request`);
      const [request] = requests;
      const headers = JSON.stringify(request!.headers);
      assert.ok(headers.includes(`key-${label}`), `${label} key sent`);
      assert.ok(!headers.includes(`key-${other}`), `${other} key not sent to ${label}`);
      const tools = ((request!.body.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);
      const own = label === "alpha" ? "AlphaTool" : "BetaTool";
      const foreign = label === "alpha" ? "BetaTool" : "AlphaTool";
      assert.ok(tools.includes(own), `${label} sends ${own}`);
      assert.ok(!tools.includes(foreign), `${label} does not send ${foreign}`);
      const system = JSON.stringify(request!.system);
      const ownRule = label === "alpha" ? "Alpha rules apply." : "Beta rules apply.";
      const foreignRule = label === "alpha" ? "Beta rules apply." : "Alpha rules apply.";
      assert.ok(system.includes(ownRule), `${label} prompt has its section`);
      assert.ok(!system.includes(foreignRule), `${label} prompt lacks the other section`);
      assert.equal(system.includes("You are agent Alpha."), label === "alpha", `${label} identity`);
    }
    assert.ok(tools(fixtures.alpha.requests[0]!).length < tools(fixtures.beta.requests[0]!).length);
  });

  await check("extra allowed directories stay with their runtime", async () => {
    const file = path.join(extraAlpha, "secret.txt");
    const eventsA = record(sessionA);
    fixtures.alpha.script([
      { kind: "tool", name: "Read", input: { file_path: file } },
      { kind: "text", text: "read" },
    ]);
    await sessionA.send("Read the extra file.");
    const readA = toolResult(eventsA, "Read");
    assert.notEqual(readA.isError, true);
    assert.ok(String(readA.content).includes("alpha-extra-content"));
    const eventsB = record(sessionB);
    fixtures.beta.script([
      { kind: "tool", name: "Read", input: { file_path: file } },
      { kind: "text", text: "refused" },
    ]);
    await sessionB.send("Read the extra file.");
    const readB = toolResult(eventsB, "Read");
    assert.equal(readB.isError, true, "B refuses a directory only A allows");
    assert.ok(!String(readB.content).includes("alpha-extra-content"));
    assert.deepEqual(runInScopeOf(sessionA, getAdditionalAllowedRoots), [extraAlpha]);
    assert.deepEqual(runInScopeOf(sessionB, getAdditionalAllowedRoots), []);
    assert.deepEqual(getAdditionalAllowedRoots(), [], "unscoped callers do not pick a runtime");
  });

  await check("registries hold only their runtime's tools, sections, skills, and plugins", async () => {
    const [a, b] = await Promise.all([runtimeA.getInventory(), runtimeB.getInventory()]);
    const names = (items: Array<{ name: string }>) => items.map((item) => item.name);
    assert.ok(names(a.tools).includes("AlphaTool") && !names(a.tools).includes("BetaTool"));
    assert.ok(names(b.tools).includes("BetaTool") && !names(b.tools).includes("AlphaTool"));
    assert.ok(names(a.promptSections).includes("alpha_rule") && !names(a.promptSections).includes("beta_rule"));
    assert.ok(names(b.promptSections).includes("beta_rule") && !names(b.promptSections).includes("alpha_rule"));
    assert.ok(names(a.skills).includes("alpha-skill") && !names(a.skills).includes("beta-skill"));
    assert.ok(names(b.skills).includes("beta-skill") && !names(b.skills).includes("alpha-skill"));
    // Plugins from `pluginDirs` are active in their runtime only.
    const pluginsA = runInScopeOf(sessionA, getActivePlugins).map((plugin) => plugin.name);
    assert.ok(pluginsA.includes("alpha-plugin") && !pluginsA.includes("beta-plugin"), String(pluginsA));
    // Plugins from `pluginDirs` are active in their runtime only.
    const pluginsB = runInScopeOf(sessionB, getActivePlugins).map((plugin) => plugin.name);
    assert.ok(pluginsB.includes("beta-plugin") && !pluginsB.includes("alpha-plugin"), String(pluginsB));
    assert.equal((await runtimeA.getHarness()).chain.includes("minimal"), true);
    assert.equal((await runtimeB.getHarness()).chain.includes("minimal"), false);
  });

  await check("flag layers, persistence, and records stay with their runtime", async () => {
    assert.deepEqual(runInScopeOf(sessionA, getFlagSettings), { maxTurns: 7 });
    assert.equal(runInScopeOf(sessionB, getFlagSettings), null);
    assert.equal(runInScopeOf(sessionA, isSessionPersistenceEnabled), false, "A keeps no transcripts");
    assert.equal(runInScopeOf(sessionB, isSessionPersistenceEnabled), true);
    assert.equal(isSessionPersistenceEnabled(), true, "the process default is unchanged");
    assert.deepEqual(await runtimeA.listSessions(), []);
    assert.deepEqual(
      (await runtimeB.listSessions()).map((summary) => summary.sessionId),
      [sessionB.id],
    );
    for (const [session, fixture, other] of [
      [sessionA, fixtures.alpha, sessionB],
      [sessionB, fixtures.beta, sessionA],
    ] as const) {
      const page = await session.getTrace();
      const requests = page.entries.filter((entry) => entry.kind === "request");
      assert.equal(
        requests.length,
        fixture.requests.length,
        `one record per request the fixture received (${page.source}, more: ${page.hasMore})`,
      );
      assert.ok(!JSON.stringify(page.entries).includes(other.id), "no record of the other session");
      for (const entry of page.entries) {
        if (entry.kind === "decision" && entry.decision.sessionId !== undefined) {
          assert.equal(entry.decision.sessionId, session.id);
        }
      }
    }
  });

  await check("shell commands see their runtime's .env and env settings", async () => {
    const read = (name: string) => (process.platform === "win32" ? `echo "$${name}"` : `printenv ${name} || true`);
    const [markA, markB, settingA, settingB] = await Promise.all([
      sessionA.runShell(read("MR_MARK")),
      sessionB.runShell(read("MR_MARK")),
      sessionA.runShell(read("MR_SETTING")),
      sessionB.runShell(read("MR_SETTING")),
    ]);
    assert.ok(markA.output.includes("mark-alpha") && !markA.output.includes("mark-beta"), markA.output);
    assert.ok(markB.output.includes("mark-beta") && !markB.output.includes("mark-alpha"), markB.output);
    assert.ok(!settingA.output.includes("setting-beta"), settingA.output);
    assert.ok(settingB.output.includes("setting-beta"), settingB.output);
    assertProcessClean("after shell commands");
  });

  await check("trust granted for the session stays with its runtime", async () => {
    assert.equal(await runInScopeOf(sessionA, () => isProjectTrusted(alpha.cwd)), true);
    assert.equal(await runInScopeOf(sessionB, () => isProjectTrusted(alpha.cwd)), false);
    assert.equal(await runInScopeOf(sessionA, () => isProjectTrusted(beta.cwd)), false);
    assert.equal(await isProjectTrusted(alpha.cwd), false, "the process scope gains no trust");
    const third = await sdk.createAgentRuntime({
      cwd: alpha.cwd,
      services: false,
      hardenPrivateData: false,
      logger: quiet,
    });
    try {
      assert.equal(third.report.projectTrusted, false, "a later runtime on A's workspace is not trusted");
      assert.equal((await third.getInventory()).workspaceTrusted, false);
    } finally {
      await third.dispose();
    }
  });

  await check("disposing A while B is mid-turn leaves B working", async () => {
    const before = fixtures.beta.requests.length;
    fixtures.beta.script([{ kind: "text", text: "slow beta", delayMs: 600 }]);
    const pending = sessionB.send("Take your time.");
    while (fixtures.beta.requests.length === before) await new Promise((resolve) => setTimeout(resolve, 10));
    await runtimeA.dispose();
    assert.equal(sessionA.closed, true);
    await assert.rejects(runtimeA.createSession({ model: "mr-alpha" }), (error: unknown) =>
      sdk.isAgentSdkError(error, "closed"),
    );
    assert.equal((await pending).reason, "completed");
    fixtures.beta.script([{ kind: "text", text: "still here" }]);
    assert.equal((await sessionB.send("Again.")).reason, "completed");
    assert.ok(JSON.stringify(fixtures.beta.requests.at(-1)!.headers).includes("key-beta"));
    const mark = await sessionB.runShell(process.platform === "win32" ? 'echo "$MR_MARK"' : "printenv MR_MARK");
    assert.ok(mark.output.includes("mark-beta"), mark.output);
    assert.deepEqual(getAdditionalAllowedRoots(), [], "the only live runtime has no extra directories");
  });
} finally {
  await runtimeA.dispose();
  await runtimeB.dispose();
  await Promise.all([fixtures.alpha.close(), fixtures.beta.close()]);
}

await check("process.env is unchanged after both runtimes are disposed", async () => {
  assertProcessClean("after disposal");
  assert.deepEqual({ ...process.env }, parentEnvironment);
});

process.chdir(os.tmpdir());
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log("\nMulti-runtime isolation passed.");

function tools(request: { body: Record<string, unknown> }): string[] {
  return ((request.body.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);
}
