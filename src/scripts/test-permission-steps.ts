/**
 * Permission steps: decisions follow declared capabilities, not tool names.
 *
 * Verifies:
 * - Every built-in tool, copied under another name with the same capability
 *   declaration, gets the same decision, reason and request in every mode,
 *   with no rule, an allow rule and a deny rule, and with command, domain and
 *   named rules.
 * - A missing, invalid or contradictory declaration, an unparsed shell
 *   syntax, a path that is not exactly the plan file, and a step or a tool
 *   that throws never widen what the call may do.
 * - `resolution` names the deciding step, the steps consulted and the matched
 *   rule with its source, and the step order of each mode is fixed.
 *
 * The Auto Mode classifier talks to the local Anthropic fixture.
 *
 * Run: node --import tsx src/scripts/test-permission-steps.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-permission-steps-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent"), { recursive: true }),
]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);

const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const { checkPermission, permissionStepOrder } = await import("../permissions/permissions.js");
type PermissionMode = import("../permissions/permissions.js").PermissionMode;
type PermissionResponse = import("../permissions/permissions.js").PermissionResponse;
type PermissionRuleSet = import("../permissions/permissions.js").PermissionRuleSet;
const { getRegisteredTools } = await import("../tools/index.js");
type Tool = import("../tools/Tool.js").Tool;
type ToolCapabilities = import("../tools/capabilities.js").ToolCapabilities;
const { capabilitiesFromMcpAnnotations } = await import("../tools/capabilities.js");
const { getPlanFilePath } = await import("../context/plans.js");
const { resetAutoModeState } = await import("../permissions/autoModeState.js");
const { getSandboxCapability } = await import("../sandbox/availability.js");

const MODES: PermissionMode[] = ["default", "plan", "auto"];
const CLASSIFIER_ALLOW = {
  kind: "tool" as const,
  name: "classify_result",
  input: { thinking: "fixture", shouldBlock: false, reason: "fixture verdict: allow" },
};

let passed = 0;
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${label}`);
}

interface DecideOptions {
  mode: PermissionMode;
  allow?: string[];
  deny?: string[];
  session?: PermissionRuleSet;
}

async function decide(
  tool: Tool,
  input: Record<string, unknown>,
  options: DecideOptions,
): Promise<PermissionResponse & { classifier: boolean }> {
  resetAutoModeState();
  fixture.script([CLASSIFIER_ALLOW]);
  const before = fixture.requests.length;
  const result = await checkPermission({
    tool,
    input,
    cwd,
    mode: options.mode,
    settings: { allow: options.allow ?? [], deny: options.deny ?? [], mode: options.mode },
    ...(options.session ? { sessionRules: options.session } : {}),
  });
  return { ...result, classifier: fixture.requests.length > before };
}

function stubTool(overrides: {
  name: string;
  isReadOnly?: boolean | (() => boolean);
  capabilities?: unknown;
  properties?: Record<string, unknown>;
}): Tool {
  const readOnly = overrides.isReadOnly ?? false;
  return {
    name: overrides.name,
    description: `${overrides.name} test tool`,
    inputSchema: { type: "object", properties: overrides.properties ?? {} },
    isReadOnly: typeof readOnly === "function" ? readOnly : () => readOnly,
    isEnabled: () => true,
    call: async () => ({ content: "ok" }),
    render: { kind: "generic" },
    ...(overrides.capabilities !== undefined ? { capabilities: overrides.capabilities as ToolCapabilities } : {}),
  } as Tool;
}

const planFile = getPlanFilePath();
const file = (name: string) => path.join(cwd, name);

/** Inputs per built-in tool; a tool not listed is called with an empty input. */
const INPUTS: Record<string, Array<Record<string, unknown>>> = {
  Read: [{ file_path: file("src/app.ts") }],
  Write: [
    { file_path: file("src/app.ts"), content: "x" },
    { file_path: planFile, content: "# Plan" },
  ],
  Edit: [{ file_path: file("src/app.ts"), old_string: "a", new_string: "b" }],
  MultiEdit: [{ file_path: file("src/app.ts"), edits: [{ old_string: "a", new_string: "b" }] }],
  Bash: [
    { command: "git status" },
    { command: "npm install left-pad" },
    { command: "rm -rf build" },
    { command: "sudo ls" },
    { command: "git status && touch x" },
    {},
  ],
  PowerShell: [{ command: "Get-ChildItem" }],
  WebFetch: [
    { url: "https://docs.python.org/3/", prompt: "p" },
    { url: "https://example.com/page", prompt: "p" },
    { url: "not a url", prompt: "p" },
    {},
  ],
  Skill: [{ skill: "review" }, {}],
  LSP: [{ operation: "definition", file_path: file("src/app.ts"), line: 1, character: 1 }],
};

/** Rules with a pattern, written for the built-in name; `%` stands for the tool name. */
const PATTERN_RULES: Record<string, Array<{ input: Record<string, unknown>; allow?: string[]; deny?: string[] }>> = {
  Bash: [
    { input: { command: "npm install left-pad" }, allow: ["%(npm install*)"] },
    { input: { command: "npm install x && rm -rf build" }, allow: ["%(npm install*)"] },
    { input: { command: "git push origin main" }, deny: ["%(git push*)"] },
    { input: { command: "git status" }, deny: ["%(git status*)"] },
    { input: { command: "python script.py" }, allow: ["%(python*)"] },
    { input: { command: "npm test" }, allow: ["%(*)"] },
  ],
  WebFetch: [
    { input: { url: "https://example.com/page", prompt: "p" }, allow: ["%(domain:example.com)"] },
    { input: { url: "https://api.example.com/page", prompt: "p" }, deny: ["%(example.com)"] },
    { input: { url: "https://docs.python.org/3/", prompt: "p" }, deny: ["%(domain:docs.python.org)"] },
    { input: { url: "https://evil.test/", prompt: "p" }, allow: ["%(domain:example.com)"] },
  ],
  Skill: [
    { input: { skill: "review" }, allow: ["%(review)"] },
    { input: { skill: "review" }, deny: ["%(rev*)"] },
    { input: { skill: "deploy" }, allow: ["%(review)"] },
  ],
  Read: [{ input: { file_path: file("src/app.ts") }, deny: ["%(src/**)"] }],
  PowerShell: [{ input: { command: "Get-ChildItem" }, allow: ["%(Get-*)"] }],
};

const builtins = getRegisteredTools().filter((tool) => !tool.isMcp);
const byName = (name: string) => {
  const tool = builtins.find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool;
};
const renamed = (tool: Tool, name: string): Tool => ({ ...tool, name });

async function main(): Promise<void> {
  console.log("\n[1] the same capabilities under another name");

  await check("every built-in tool decides the same under another name", async () => {
    let compared = 0;
    for (const tool of builtins) {
      const alias = `Alt${tool.name}`;
      const copy = renamed(tool, alias);
      // Only the tool that runs in the OS sandbox consults the sandbox step (checked in [3]).
      const shown = (result: PermissionResponse & { classifier: boolean }, name: string) =>
        JSON.stringify({
          behavior: result.behavior,
          reason: result.reason,
          request: result.request,
          step: result.resolution?.step,
          path: result.resolution?.path.filter((step) => step !== "sandbox-auto-allow"),
          rule: result.resolution?.rule,
          classifier: result.classifier,
        })
          .split(name)
          .join("<TOOL>");
      const cases: Array<{ input: Record<string, unknown>; allow?: string[]; deny?: string[] }> = [];
      for (const input of INPUTS[tool.name] ?? [{}]) {
        cases.push({ input }, { input, allow: ["%"] }, { input, deny: ["%"] });
      }
      cases.push(...(PATTERN_RULES[tool.name] ?? []));
      for (const item of cases) {
        for (const mode of MODES) {
          for (const where of ["settings", "session"] as const) {
            if (where === "session" && !item.allow && !item.deny) continue;
            const options = (name: string): DecideOptions => {
              const allow = (item.allow ?? []).map((rule) => rule.replace("%", name));
              const deny = (item.deny ?? []).map((rule) => rule.replace("%", name));
              return where === "settings" ? { mode, allow, deny } : { mode, session: { allow, deny } };
            };
            const original = await decide(tool, item.input, options(tool.name));
            const aliased = await decide(copy, item.input, options(alias));
            assert.equal(
              shown(aliased, alias),
              shown(original, tool.name),
              `${tool.name} as ${alias}, ${mode}, ${where} ${JSON.stringify(item)}`,
            );
            compared += 1;
          }
        }
      }
    }
    assert.ok(compared > 500, `compared ${compared} decisions`);
  });

  await check("a rule naming the built-in tool does not reach the renamed copy", async () => {
    const copy = renamed(byName("Bash"), "AltBash");
    const input = { command: "npm install left-pad" };
    assert.equal((await decide(copy, input, { mode: "default", allow: ["Bash(npm install*)"] })).behavior, "ask");
    assert.equal((await decide(copy, input, { mode: "default", deny: ["Bash"] })).behavior, "ask");
  });

  console.log("\n[2] declarations that are missing, invalid or contradictory");

  await check("a tool without a declaration is never coordination or Plan Mode safe, whatever its name", async () => {
    for (const name of ["TodoWrite", "Read", "Bash", "WebFetch", "Custom"]) {
      const tool = stubTool({ name });
      const input = { command: "git status", url: "https://docs.python.org/3/", file_path: planFile };
      const normal = await decide(tool, input, { mode: "default" });
      assert.equal(normal.behavior, "ask", `${name} default`);
      assert.equal(normal.resolution?.step, "default-ask", `${name} default step`);
      assert.equal((await decide(tool, input, { mode: "plan" })).behavior, "deny", `${name} plan`);
      const auto = await decide(tool, input, { mode: "auto" });
      assert.equal(auto.classifier, true, `${name} auto goes to the classifier`);
      assert.equal(await matches(tool, input, `${name}(git*)`), false, `${name} has no command rules`);
    }
  });

  await check("an invalid or contradictory declaration loses the read-only fast path", async () => {
    const declarations: Array<[string, unknown]> = [
      ["unknown field", { reads: "workspace", planModeAllowed: true, extra: true }],
      ["invalid scope", { reads: "everything", planModeAllowed: true }],
      ["read-only with writes", { writes: "workspace" }],
      ["read-only with shell", { exec: "shell", commandSyntax: "posix", planModeAllowed: "read_only_command" }],
      ["coordination with writes", { coordination: true, writes: "workspace" }],
      ["coordination with alwaysAsk", { coordination: true, alwaysAsk: true }],
      ["command syntax without shell", { reads: "workspace", commandSyntax: "posix" }],
      ["unknown command syntax", { exec: "shell", commandSyntax: "powershell" }],
      ["plan file policy without writes", { reads: "workspace", planModeAllowed: "plan_file_only" }],
      ["non-boolean alwaysAsk", { reads: "workspace", alwaysAsk: "yes" }],
      ["not an object", "reads"],
    ];
    for (const [label, capabilities] of declarations) {
      const tool = stubTool({ name: "Broken", isReadOnly: true, capabilities });
      const input = { command: "git status", file_path: planFile };
      const normal = await decide(tool, input, { mode: "default" });
      assert.equal(normal.behavior, "ask", `${label}: default`);
      assert.deepEqual(normal.resolution?.path, ["read-only", "deny-rules", "allow-rules", "default-ask"], label);
      assert.equal(normal.request.risk, "Medium risk: operation may change local state", `${label}: risk`);
      assert.equal((await decide(tool, input, { mode: "plan" })).behavior, "deny", `${label}: plan`);
      const auto = await decide(tool, input, { mode: "auto" });
      assert.equal(auto.resolution?.step, "auto-classifier", `${label}: auto`);
      // Rules that name the tool still apply.
      assert.equal((await decide(tool, input, { mode: "default", deny: ["Broken"] })).behavior, "deny", label);
      assert.equal((await decide(tool, input, { mode: "default", allow: ["Broken"] })).behavior, "allow", label);
    }
  });

  await check(
    "a valid read-only declaration keeps the fast path; without one the tool's own answer stands",
    async () => {
      const declared = stubTool({ name: "Lookup", isReadOnly: true, capabilities: { reads: "workspace" } });
      assert.equal((await decide(declared, {}, { mode: "default" })).reason, "read-only tool");
      assert.equal((await decide(declared, {}, { mode: "plan" })).behavior, "deny", "not declared safe for planning");
      const undeclared = stubTool({ name: "Legacy", isReadOnly: true });
      assert.equal((await decide(undeclared, {}, { mode: "default" })).reason, "read-only tool");
      const planSafe = stubTool({ name: "Peek", capabilities: { reads: "workspace", planModeAllowed: true } });
      assert.equal(
        (await decide(planSafe, {}, { mode: "plan" })).behavior,
        "deny",
        "planModeAllowed needs a read-only tool",
      );
    },
  );

  await check("MCP hints never approve: contradictory hints ask, read-only hints stay out of Plan Mode", async () => {
    const mcp = (name: string, annotations: Parameters<typeof capabilitiesFromMcpAnnotations>[0]) =>
      ({
        ...stubTool({
          name,
          isReadOnly: annotations?.readOnlyHint ?? false,
          capabilities: capabilitiesFromMcpAnnotations(annotations),
        }),
        isMcp: true,
      }) as Tool;
    const contradictory = mcp("mcp__demo__both", { readOnlyHint: true, destructiveHint: true });
    assert.equal((await decide(contradictory, {}, { mode: "default" })).behavior, "ask");
    assert.equal((await decide(contradictory, {}, { mode: "auto" })).resolution?.step, "auto-classifier");
    const readOnly = mcp("mcp__demo__read", { readOnlyHint: true, openWorldHint: false });
    assert.equal((await decide(readOnly, {}, { mode: "default" })).reason, "read-only tool");
    assert.equal((await decide(readOnly, {}, { mode: "plan" })).behavior, "deny");
    assert.equal((await decide(readOnly, {}, { mode: "default", deny: ["mcp__demo__*"] })).behavior, "deny");
    assert.equal((await decide(readOnly, {}, { mode: "auto", deny: ["mcp__demo__*"] })).behavior, "deny");
    const writing = mcp("mcp__demo__write", undefined);
    assert.equal((await decide(writing, {}, { mode: "default" })).behavior, "ask");
    assert.equal((await decide(writing, {}, { mode: "default", deny: ["mcp__demo__*"] })).behavior, "deny");
  });

  console.log("\n[3] shell, network and path boundaries");

  await check("recursive shell-directory cleanup is rejected before grants and reviewers", async () => {
    const tool = stubTool({ name: "Sh", capabilities: { exec: "shell", commandSyntax: "posix" } });
    const command = 'cd "$(mktemp -d)" && pwd; cd /; rm -rf "$OLDPWD"';
    for (const mode of ["default", "auto", "plan", "yolo"] as const) {
      const result = await decide(tool, { command }, { mode, allow: ["Sh"] });
      assert.equal(result.behavior, "deny");
      assert.equal(result.resolution?.step, "shell-hard-deny");
      assert.equal(result.classifier, false);
    }
  });

  await check("a shell tool without a declared syntax is not parsed", async () => {
    const tool = stubTool({
      name: "Run",
      capabilities: { exec: "shell", planModeAllowed: false, targets: { commandKey: "command" } },
    });
    const readOnly = { command: "git status" };
    assert.equal((await decide(tool, readOnly, { mode: "default" })).behavior, "ask", "no read-only fast path");
    assert.equal((await decide(tool, readOnly, { mode: "plan" })).behavior, "deny");
    assert.equal((await decide(tool, readOnly, { mode: "default", allow: ["Run(git*)"] })).behavior, "ask");
    assert.equal((await decide(tool, readOnly, { mode: "default", deny: ["Run(git*)"] })).behavior, "ask");
    assert.equal((await decide(tool, readOnly, { mode: "default", deny: ["Run"] })).behavior, "deny");
    const auto = await decide(tool, { command: "sudo ls" }, { mode: "auto" });
    assert.equal(auto.resolution?.step, "auto-classifier", "nothing but the classifier decides");
  });

  await check("a shell tool with POSIX syntax gets the Bash checks but not sandbox auto-allow", async () => {
    const tool = stubTool({
      name: "Sh",
      capabilities: { exec: "shell", commandSyntax: "posix", planModeAllowed: "read_only_command" },
    });
    assert.equal((await decide(tool, { command: "git status" }, { mode: "plan" })).behavior, "allow");
    assert.equal((await decide(tool, { command: "touch x" }, { mode: "plan" })).behavior, "deny");
    assert.equal(
      (await decide(tool, { command: "git status" }, { mode: "plan", deny: ["Sh(git status*)"] })).resolution?.step,
      "shell-deny-rules",
    );
    assert.equal((await decide(tool, { command: "sudo ls" }, { mode: "auto" })).resolution?.step, "shell-hard-deny");
    for (const rule of ["Sh", "Sh(*)", "Sh(python*)"]) {
      const auto = await decide(tool, { command: "python x.py" }, { mode: "auto", allow: [rule] });
      assert.equal(auto.resolution?.step, "auto-classifier", `${rule} does not skip the classifier`);
    }
    assert.equal(
      (await decide(tool, { command: "npm test" }, { mode: "auto", allow: ["Sh(npm test*)"] })).resolution?.step,
      "safe-allow-rules",
    );
    assert.equal(
      (await decide(tool, { command: "rm -rf build" }, { mode: "default" })).reason,
      "dangerous shell command requires confirmation",
    );

    const managed = renamed(byName("Bash"), "ManagedShell");
    async function checkCompoundDeny() {
      const rule = "ManagedShell(git push*)";
      const compound = await decide(
        managed,
        { command: "echo hi && git push origin main" },
        { mode: "default", deny: [rule] },
      );
      assert.equal(compound.behavior, "deny", "explicit subcommand denies apply regardless of sandbox availability");
      assert.equal(compound.resolution?.step, "shell-deny-rules");
      assert.deepEqual(compound.resolution?.rule, { rule, list: "deny", source: "settings" });
      assert.ok(!compound.resolution?.path.includes("sandbox-auto-allow"));
    }
    await checkCompoundDeny();

    // The fixture's model profile lives in the same file; keep it.
    const settingsPath = path.join(home, ".easy-agent", "settings.json");
    const original = await readFile(settingsPath, "utf8");
    await writeFile(
      settingsPath,
      JSON.stringify({ ...JSON.parse(original), sandbox: { enabled: true, autoAllowBashIfSandboxed: true } }),
    );
    try {
      const input = { command: "npm install left-pad" };
      const bash = await decide(byName("Bash"), input, { mode: "default" });
      const custom = await decide(tool, input, { mode: "default" });
      const managedDecision = await decide(managed, input, { mode: "default" });
      assert.equal(managedDecision.behavior, bash.behavior, "managed executor auto-allow is independent of name");
      await checkCompoundDeny();
      assert.equal(bash.behavior, getSandboxCapability().available ? "allow" : "ask");
      assert.equal(custom.behavior, "ask", "only the tool that runs in the sandbox is auto-allowed");
      assert.ok(!custom.resolution?.path.includes("sandbox-auto-allow"));
    } finally {
      await writeFile(settingsPath, original);
    }
  });

  await check("a preapproved host or a domain rule approves a fetch, never a write", async () => {
    const properties = { url: { type: "string" }, host: { type: "string" } };
    const docs = { url: "https://docs.python.org/3/", host: "docs.python.org" };
    const fetchOnly = stubTool({
      name: "Fetch",
      isReadOnly: true,
      properties,
      capabilities: { network: { urlKey: "url", preapproved: true }, planModeAllowed: true },
    });
    assert.equal((await decide(fetchOnly, docs, { mode: "default" })).reason, "preapproved documentation host");
    assert.equal((await decide(fetchOnly, docs, { mode: "plan" })).resolution?.step, "network-domain");
    assert.equal((await decide(fetchOnly, { url: "https://example.com/" }, { mode: "auto" })).behavior, "ask");
    assert.equal((await decide(fetchOnly, { url: 42 }, { mode: "default" })).behavior, "ask");

    const notPreapproved = stubTool({
      name: "Fetch",
      isReadOnly: true,
      properties,
      capabilities: { network: { urlKey: "url" } },
    });
    assert.equal((await decide(notPreapproved, docs, { mode: "default" })).behavior, "ask");
    assert.equal((await decide(notPreapproved, docs, { mode: "plan" })).reason, "plan mode blocks Fetch");

    const byHost = stubTool({
      name: "Ping",
      properties,
      capabilities: { network: { domainKey: "host" } },
    });
    assert.equal((await decide(byHost, docs, { mode: "default" })).behavior, "ask");
    assert.equal(
      (await decide(byHost, docs, { mode: "default", allow: ["Ping(domain:python.org)"] })).behavior,
      "allow",
    );
    assert.equal((await decide(byHost, docs, { mode: "auto", deny: ["Ping(domain:python.org)"] })).behavior, "deny");

    const upload = stubTool({
      name: "Upload",
      properties,
      capabilities: { writes: "workspace", network: { urlKey: "url", preapproved: true } },
    });
    const preapproved = await decide(upload, docs, { mode: "default" });
    assert.equal(preapproved.behavior, "ask");
    assert.ok(!preapproved.resolution?.path.includes("network-domain"));
    assert.equal(
      (await decide(upload, docs, { mode: "default", deny: ["Upload(domain:python.org)"] })).behavior,
      "deny",
    );
    assert.equal((await decide(upload, docs, { mode: "plan", allow: ["Upload(domain:python.org)"] })).behavior, "deny");
  });

  await check("Plan Mode allows a write only when every path target is exactly the plan file", async () => {
    const write = byName("Write");
    const allowed = await decide(write, { file_path: planFile, content: "x" }, { mode: "plan" });
    assert.equal(allowed.behavior, "allow");
    const outside = [
      path.join(path.dirname(planFile), "..", "other.md"),
      `${planFile}/../other.md`,
      `${planFile}.bak`,
      ` ${planFile}`,
      `${planFile} `,
      path.basename(planFile),
      file("plan.md"),
      "",
      42,
      undefined,
    ];
    for (const filePath of outside) {
      const result = await decide(write, { file_path: filePath, content: "x" }, { mode: "plan", allow: ["Write"] });
      assert.equal(result.behavior, "deny", `plan mode blocks ${JSON.stringify(filePath)}`);
    }

    const copyTool = stubTool({
      name: "Copy",
      properties: { from: { type: "string" }, to: { type: "string" } },
      capabilities: { writes: "workspace", planModeAllowed: "plan_file_only", targets: { pathKeys: ["from", "to"] } },
    });
    assert.equal((await decide(copyTool, { from: planFile, to: planFile }, { mode: "plan" })).behavior, "allow");
    assert.equal((await decide(copyTool, { from: planFile, to: file("a.txt") }, { mode: "plan" })).behavior, "deny");
    assert.equal((await decide(copyTool, { from: planFile }, { mode: "plan" })).behavior, "deny");
    const noPaths = stubTool({
      name: "Dump",
      capabilities: { writes: "workspace", planModeAllowed: "plan_file_only" },
    });
    assert.equal((await decide(noPaths, { file_path: planFile }, { mode: "plan" })).behavior, "deny");
  });

  console.log("\n[4] failures deny");

  await check("a tool or a step that throws denies the call in every mode", async () => {
    const throwing = stubTool({
      name: "Throws",
      capabilities: { reads: "workspace" },
      isReadOnly: () => {
        throw new Error("boom");
      },
    });
    for (const mode of MODES) {
      const result = await decide(throwing, {}, { mode, allow: ["Throws"] });
      assert.equal(result.behavior, "deny", mode);
      assert.equal(result.resolution?.step, "resolve-capabilities", mode);
      assert.match(result.reason, /boom/);
      assert.equal(result.request.toolName, "Throws");
    }

    const brokenRules = {
      get allow(): string[] {
        throw new Error("rules unavailable");
      },
      deny: [],
    } as PermissionRuleSet;
    const write = byName("Write");
    const input = { file_path: file("a.txt"), content: "x" };
    const normal = await decide(write, input, { mode: "default", allow: ["Write"], session: brokenRules });
    assert.equal(normal.behavior, "deny");
    assert.equal(normal.resolution?.step, "allow-rules");
    assert.deepEqual(normal.resolution?.path, ["read-only", "deny-rules", "allow-rules"]);
    const auto = await decide(write, input, { mode: "auto", allow: ["Write"], session: brokenRules });
    assert.equal(auto.behavior, "deny");
    assert.equal(auto.resolution?.step, "safe-allow-rules");
    assert.equal(auto.classifier, false);
  });

  console.log("\n[5] structured results");

  await check("the step order of each mode is fixed", () => {
    assert.deepEqual(permissionStepOrder("default"), [
      "network-domain",
      "shell-deny-rules",
      "coordination",
      "always-ask",
      "read-only",
      "deny-rules",
      "allow-rules",
      "sandbox-auto-allow",
      "dangerous-shell",
      "default-ask",
    ]);
    assert.deepEqual(permissionStepOrder("plan"), ["network-domain", "shell-deny-rules", "coordination", "plan-mode"]);
    assert.deepEqual(permissionStepOrder("auto"), [
      "network-domain",
      "shell-deny-rules",
      "coordination",
      "always-ask",
      "deny-rules",
      "shell-hard-deny",
      "read-only",
      "safe-allow-rules",
      "auto-classifier",
    ]);
  });

  await check("resolution reports the deciding step, the steps consulted, and the rule with its source", async () => {
    const write = byName("Write");
    const bash = byName("Bash");
    const writeInput = { file_path: file("a.txt"), content: "x" };
    const cases: Array<{
      label: string;
      result: PermissionResponse;
      behavior: string;
      path: string[];
      rule?: { rule: string; list: string; source: string };
    }> = [
      {
        label: "write, no rules",
        result: await decide(write, writeInput, { mode: "default" }),
        behavior: "ask",
        path: ["read-only", "deny-rules", "allow-rules", "default-ask"],
      },
      {
        label: "write, settings allow",
        result: await decide(write, writeInput, { mode: "default", allow: ["Write"] }),
        behavior: "allow",
        path: ["read-only", "deny-rules", "allow-rules"],
        rule: { rule: "Write", list: "allow", source: "settings" },
      },
      {
        label: "write, session deny over settings allow",
        result: await decide(write, writeInput, {
          mode: "default",
          allow: ["Write"],
          session: { allow: [], deny: ["Write"] },
        }),
        behavior: "deny",
        path: ["read-only", "deny-rules"],
        rule: { rule: "Write", list: "deny", source: "session" },
      },
      {
        label: "session rule listed before a settings rule",
        result: await decide(
          bash,
          { command: "npm test" },
          {
            mode: "default",
            allow: ["Bash(npm *)"],
            session: { allow: ["Bash(npm test*)"], deny: [] },
          },
        ),
        behavior: "allow",
        path: ["shell-deny-rules", "read-only", "deny-rules", "allow-rules"],
        rule: { rule: "Bash(npm test*)", list: "allow", source: "session" },
      },
      {
        label: "bash deny rule on a read-only command",
        result: await decide(bash, { command: "git status" }, { mode: "plan", deny: ["Bash(git status*)"] }),
        behavior: "deny",
        path: ["shell-deny-rules"],
        rule: { rule: "Bash(git status*)", list: "deny", source: "settings" },
      },
      {
        label: "bash dangerous command",
        result: await decide(bash, { command: "rm -rf build" }, { mode: "default" }),
        behavior: "ask",
        path: ["shell-deny-rules", "read-only", "deny-rules", "allow-rules", "sandbox-auto-allow", "dangerous-shell"],
      },
      {
        label: "bash read-only command in plan mode",
        result: await decide(bash, { command: "git status" }, { mode: "plan" }),
        behavior: "allow",
        path: ["shell-deny-rules", "plan-mode"],
      },
      {
        label: "explicit deny overrides coordination in auto mode",
        result: await decide(byName("TodoWrite"), { todos: [] }, { mode: "auto", deny: ["TodoWrite"] }),
        behavior: "deny",
        path: ["coordination", "deny-rules"],
        rule: { rule: "TodoWrite", list: "deny", source: "settings" },
      },
      {
        label: "entering plan mode",
        result: await decide(byName("EnterPlanMode"), {}, { mode: "auto", allow: ["EnterPlanMode"] }),
        behavior: "ask",
        path: ["always-ask"],
      },
      {
        label: "web fetch domain rule",
        result: await decide(
          byName("WebFetch"),
          { url: "https://api.example.com/x", prompt: "p" },
          {
            mode: "plan",
            session: { allow: ["WebFetch(domain:example.com)"], deny: [] },
          },
        ),
        behavior: "allow",
        path: ["network-domain"],
        rule: { rule: "WebFetch(domain:example.com)", list: "allow", source: "session" },
      },
      {
        label: "auto mode classifier",
        result: await decide(write, writeInput, { mode: "auto" }),
        behavior: "allow",
        path: ["deny-rules", "read-only", "safe-allow-rules", "auto-classifier"],
      },
      {
        label: "auto mode hard deny",
        result: await decide(bash, { command: "sudo ls" }, { mode: "auto", allow: ["Bash(sudo*)"] }),
        behavior: "deny",
        path: ["shell-deny-rules", "deny-rules", "shell-hard-deny"],
      },
    ];
    for (const item of cases) {
      assert.equal(item.result.behavior, item.behavior, item.label);
      assert.deepEqual(item.result.resolution?.path, item.path, item.label);
      assert.equal(item.result.resolution?.step, item.path.at(-1), item.label);
      assert.deepEqual(item.result.resolution?.rule, item.rule, item.label);
    }
  });

  console.log(`\n[pass] permission steps verified (${passed} checks)`);
}

async function matches(tool: Tool, input: Record<string, unknown>, rule: string): Promise<boolean> {
  return (await decide(tool, input, { mode: "default", allow: [rule] })).behavior === "allow";
}

try {
  await main();
} finally {
  await fixture.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
