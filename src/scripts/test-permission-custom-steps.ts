/**
 * Permission steps from `definePermissionStep()` and
 * `createAgentRuntime({ permissionSteps })`.
 *
 * Verifies:
 * - definition and registration errors: ids, positions, steps that cannot be
 *   replaced, duplicate ids, two replacements, unknown and later anchors;
 *   a failed creation leaves nothing behind;
 * - the composed order per mode, and the inventory and `/harness` views;
 * - the matrix of what a custom deny, ask, pass, and allow decide across
 *   rules and modes;
 * - security: wherever a step sits, its allow or ask never gets past deny
 *   rules (also per shell subcommand and per domain), Plan Mode, the Auto Mode
 *   high-risk list, tools that always ask, an untrusted workspace, or a
 *   request to leave the sandbox; a sub-agent's calls get the same steps under
 *   the parent's rules;
 * - a step that throws, times out, returns something invalid, tries to change
 *   its input, or outlives its runtime denies the call;
 * - `resolution` names the custom step, its source, and the boundary;
 * - without custom steps nothing changes (the golden of
 *   `test:permission-decisions` covers the full matrix).
 *
 * Run: node --import tsx src/scripts/test-permission-custom-steps.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-permission-custom-steps-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
const untrustedCwd = path.join(root, "untrusted");
const sandboxCwd = path.join(root, "sandboxed");
await Promise.all(
  [home, cwd, untrustedCwd, sandboxCwd].map((dir) => mkdir(path.join(dir, ".easy-agent"), { recursive: true })),
);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
await writeFile(
  path.join(sandboxCwd, ".easy-agent", "settings.json"),
  JSON.stringify({ sandbox: { enabled: true, failClosed: false } }),
);

const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const { definePermissionStep } = await import("../sdk/experimental.js");
const { registerDefinedPermissionSteps } = await import("../sdk/definePermissionStep.js");
type DefinedPermissionStep = import("../sdk/experimental.js").DefinedPermissionStep;
type PermissionStepDefinition = import("../sdk/experimental.js").PermissionStepDefinition;
type PermissionStepCall = import("../sdk/experimental.js").PermissionStepCall;
type PermissionStepContext = import("../sdk/experimental.js").PermissionStepContext;
const { checkPermission, permissionStepOrder } = await import("../permissions/permissions.js");
type PermissionMode = import("../permissions/permissions.js").PermissionMode;
type PermissionResponse = import("../permissions/permissions.js").PermissionResponse;
type PermissionRuleSet = import("../permissions/permissions.js").PermissionRuleSet;
const { getRegisteredTools } = await import("../tools/index.js");
type Tool = import("../tools/Tool.js").Tool;
const { resetAutoModeState } = await import("../permissions/autoModeState.js");
const { createRuntimeScope, disposeRuntimeScope, runInRuntimeScope } = await import("../state/runtimeScope.js");
const { trustProjectForSession } = await import("../config/globalState.js");
const { listBuiltInComponents } = await import("../harness/components.js");
const { formatHarness } = await import("../harness/format.js");
const { resolveProcessHarness } = await import("../harness/resolve.js");
await trustProjectForSession(cwd);
await trustProjectForSession(sandboxCwd);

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

function stepError(fn: () => unknown, ...fragments: RegExp[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error, "permission_step"), `expected code "permission_step", got ${String(error)}`);
    for (const fragment of fragments) assert.match((error as Error).message, fragment);
    return true;
  });
}

/** Run `fn` in a fresh runtime scope with `steps` installed, then dispose the scope. */
async function withSteps<T>(steps: readonly DefinedPermissionStep[], fn: () => Promise<T> | T): Promise<T> {
  const scope = createRuntimeScope();
  try {
    return await runInRuntimeScope(scope, async () => {
      registerDefinedPermissionSteps(steps);
      return fn();
    });
  } finally {
    await disposeRuntimeScope(scope);
  }
}

interface DecideOptions {
  mode: PermissionMode;
  allow?: string[];
  deny?: string[];
  session?: PermissionRuleSet;
  cwd?: string;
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
    cwd: options.cwd ?? cwd,
    mode: options.mode,
    settings: { allow: options.allow ?? [], deny: options.deny ?? [], mode: options.mode },
    ...(options.session ? { sessionRules: options.session } : {}),
    sessionId: "session-1",
    toolUseId: "toolu_1",
  });
  return { ...result, classifier: fixture.requests.length > before };
}

const builtins = getRegisteredTools().filter((tool) => !tool.isMcp);
const byName = (name: string) => {
  const tool = builtins.find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool;
};
const file = (name: string) => path.join(cwd, name);
const write = byName("Write");
const read = byName("Read");
const bash = byName("Bash");
const webFetch = byName("WebFetch");
const writeInput = { file_path: file("a.txt"), content: "x" };

/** A step that always returns `verdict`, at `position`. */
const fixed = (
  verdict: PermissionStepDefinition extends { decide(...args: never[]): infer R } ? Awaited<R> : never,
  position: Partial<Pick<PermissionStepDefinition, "before" | "after" | "replace">> = {},
  id = "fixed",
) =>
  definePermissionStep({
    id,
    ...(Object.keys(position).length > 0 ? position : { before: "read-only" }),
    decide: () => verdict,
  });

async function main(): Promise<void> {
  console.log("\n[1] definitions and registration");

  await check("a valid definition returns a frozen handle without the function", () => {
    const step = definePermissionStep({
      id: "no-push",
      description: "Never push.",
      before: "deny-rules",
      decide: () => undefined,
    });
    assert.ok(Object.isFrozen(step) && Object.isFrozen(step.position));
    assert.deepEqual(
      { ...step, position: { ...step.position } },
      { id: "no-push", description: "Never push.", position: { before: "deny-rules" }, timeoutMs: 10_000 },
    );
    assert.equal("decide" in step, false);
  });

  await check("invalid definitions fail with code permission_step and list every problem", () => {
    const decideFn = () => undefined;
    stepError(() => definePermissionStep({ id: "Bad Id", before: "read-only", decide: decideFn }), /id must start/);
    stepError(
      () => definePermissionStep({ id: "deny-rules", before: "read-only", decide: decideFn }),
      /name of a built-in step/,
    );
    stepError(() => definePermissionStep({ id: "x", decide: decideFn }), /exactly one of before, after, or replace/);
    stepError(
      () => definePermissionStep({ id: "x", before: "read-only", after: "deny-rules", decide: decideFn }),
      /exactly one/,
    );
    for (const boundary of ["deny-rules", "network-domain", "shell-deny-rules", "plan-mode", "sandbox-auto-allow"]) {
      stepError(
        () => definePermissionStep({ id: "x", replace: boundary as never, decide: decideFn }),
        new RegExp(`"${boundary}" enforces a boundary and cannot be replaced`),
      );
    }
    stepError(
      () => definePermissionStep({ id: "x", replace: "nope" as never, decide: decideFn }),
      /must name a built-in/,
    );
    stepError(
      () => definePermissionStep({ id: "x", after: "resolve-capabilities", decide: decideFn }),
      /resolve-capabilities/,
    );
    stepError(
      () => definePermissionStep({ id: "x", before: "read-only", timeoutMs: 0, decide: decideFn }),
      /timeoutMs/,
    );
    stepError(
      () => definePermissionStep({ id: "x", before: "read-only", timeoutMs: 200_000, decide: decideFn }),
      /timeoutMs/,
    );
    stepError(
      () => definePermissionStep({ id: "x", before: "read-only", tools: ["Write"], decide: decideFn } as never),
      /unknown field "tools"/,
    );
    stepError(
      () => definePermissionStep({ id: "BAD", before: "read-only" } as never),
      /id must start/,
      /decide must be a function/,
    );
  });

  await check("registration rejects foreign values, duplicate ids, double replacements, and unknown anchors", () => {
    const run = (steps: unknown[]) => () =>
      runInRuntimeScope(createRuntimeScope(), () => registerDefinedPermissionSteps(steps as never));
    stepError(
      run([{ id: "fake", position: { before: "read-only" }, timeoutMs: 1 }]),
      /was not created by definePermissionStep/,
    );
    stepError(run([fixed("deny", {}, "a"), fixed("deny", {}, "a")]), /two permission steps have the id "a"/);
    stepError(
      run([fixed("deny", { replace: "allow-rules" }, "a"), fixed("deny", { replace: "allow-rules" }, "b")]),
      /"a" and "b" both replace the built-in step "allow-rules"/,
    );
    stepError(run([fixed("deny", { before: "nope" }, "a")]), /"nope", which is not a permission step/);
    stepError(
      run([fixed("deny", { after: "b" }, "a"), fixed("deny", { before: "read-only" }, "b")]),
      /"b", which comes later in the list/,
    );
    stepError(() => registerDefinedPermissionSteps("x" as never), /must be an array/);
  });

  await check("a runtime with conflicting steps is not created and leaves nothing behind", async () => {
    await assert.rejects(
      sdk.createAgentRuntime({
        cwd,
        services: false,
        permissionSteps: [fixed("deny", {}, "a"), fixed("deny", {}, "a")],
      }),
      (error: unknown) => sdk.isAgentSdkError(error, "permission_step"),
    );
    const runtime = await sdk.createAgentRuntime({ cwd, services: false });
    try {
      const inventory = await runtime.getInventory();
      assert.ok(inventory.permissionSteps.every((step) => step.source === "built-in"));
    } finally {
      await runtime.dispose();
    }
  });

  console.log("\n[2] order and views");

  await check("steps go where they are placed, per mode, in the order given", async () => {
    const steps = [
      fixed(undefined, { before: "deny-rules" }, "a"),
      fixed(undefined, { after: "deny-rules" }, "b"),
      fixed(undefined, { after: "deny-rules" }, "c"),
      fixed(undefined, { replace: "allow-rules" }, "d"),
      fixed(undefined, { after: "a" }, "e"),
      fixed(undefined, { before: "network-domain" }, "first"),
      fixed(undefined, { after: "plan-mode" }, "plan-only"),
    ];
    await withSteps(steps, () => {
      assert.deepEqual(permissionStepOrder("default"), [
        "first",
        "network-domain",
        "shell-deny-rules",
        "coordination",
        "always-ask",
        "read-only",
        "a",
        "e",
        "deny-rules",
        "b",
        "c",
        "d",
        "sandbox-auto-allow",
        "dangerous-shell",
        "default-ask",
      ]);
      assert.deepEqual(permissionStepOrder("plan"), [
        "first",
        "network-domain",
        "shell-deny-rules",
        "coordination",
        "plan-mode",
        "plan-only",
      ]);
      assert.deepEqual(permissionStepOrder("auto"), [
        "first",
        "network-domain",
        "shell-deny-rules",
        "coordination",
        "always-ask",
        "a",
        "e",
        "deny-rules",
        "b",
        "c",
        "shell-hard-deny",
        "read-only",
        "safe-allow-rules",
        "auto-classifier",
      ]);
    });
    assert.deepEqual(permissionStepOrder("plan"), ["network-domain", "shell-deny-rules", "coordination", "plan-mode"]);
  });

  await check("the inventory and /harness show the final order and the source of every step", async () => {
    const runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      permissionSteps: [
        definePermissionStep({
          id: "no-push",
          description: "Never push.",
          before: "deny-rules",
          decide: () => undefined,
        }),
        fixed(undefined, { replace: "default-ask" }, "my-ask"),
      ],
    });
    try {
      const inventory = await runtime.getInventory();
      const byId = new Map(inventory.permissionSteps.map((item) => [item.id, item]));
      assert.deepEqual(byId.get("permission_step:no-push"), {
        kind: "permission_step",
        id: "permission_step:no-push",
        name: "no-push",
        source: "sdk",
        enabled: true,
        description: "Never push.",
        replaceable: false,
        position: { before: "deny-rules" },
        order: { default: 5, auto: 4, yolo: 2 },
      });
      const replaced = byId.get("permission_step:default-ask");
      assert.equal(replaced?.enabled, false);
      assert.equal(replaced?.replacedBy, "my-ask");
      assert.equal(replaced?.replaceable, true);
      assert.deepEqual(replaced?.order, {});
      assert.deepEqual(byId.get("permission_step:my-ask")?.order, { default: 10 });
      assert.equal(byId.get("permission_step:deny-rules")?.replaceable, false);
      assert.equal(byId.get("permission_step:deny-rules")?.source, "built-in");

      const events: import("../sdk/index.js").SessionEvent[] = [];
      const session = await runtime.createSession({ persist: false });
      session.subscribe((event) => events.push(event));
      await session.send("/harness");
      const harnessText = events
        .flatMap((event) => (event.type === "command_output" ? [event.message] : []))
        .join("\n");
      assert.match(harnessText, /Permission steps \(in evaluation order\)/);
      assert.match(
        harnessText,
        /default +network-domain, shell-deny-rules, coordination, always-ask, read-only, no-push \(sdk\), deny-rules, allow-rules, sandbox-auto-allow, dangerous-shell, my-ask \(sdk\)/,
      );
      assert.match(harnessText, /replaced: default-ask \(Replaced by the permission step "my-ask"\.\)/);
      await session.close();
    } finally {
      await runtime.dispose();
    }
    const plain = formatHarness(resolveProcessHarness(), listBuiltInComponents(resolveProcessHarness()));
    assert.match(plain, /\n {2}plan +network-domain, shell-deny-rules, coordination, plan-mode\n/);
    assert.doesNotMatch(plain, /\(sdk\)/);
  });

  console.log("\n[3] what custom verdicts decide");

  await check("deny, ask, pass, and allow across rules and modes", async () => {
    type Row = { mode: PermissionMode; rules: "none" | "allow" | "deny" };
    const rows: Row[] = MODES.flatMap((mode) => (["none", "allow", "deny"] as const).map((rules) => ({ mode, rules })));
    const optionsOf = (row: Row): DecideOptions => ({
      mode: row.mode,
      ...(row.rules === "allow" ? { allow: ["Write"] } : {}),
      ...(row.rules === "deny" ? { deny: ["Write"] } : {}),
    });
    const builtIn = new Map<string, PermissionResponse & { classifier: boolean }>();
    for (const row of rows) builtIn.set(`${row.mode}/${row.rules}`, await decide(write, writeInput, optionsOf(row)));

    const expected: Record<string, Record<string, string>> = {
      // verdict → "mode/rules" → behavior
      deny: Object.fromEntries(rows.map((row) => [`${row.mode}/${row.rules}`, "deny"])),
      ask: {
        "default/none": "ask",
        "default/allow": "ask",
        "default/deny": "deny",
        "plan/none": "deny",
        "plan/allow": "deny",
        "plan/deny": "deny",
        "auto/none": "ask",
        "auto/allow": "ask",
        "auto/deny": "deny",
      },
      allow: {
        "default/none": "allow",
        "default/allow": "allow",
        "default/deny": "deny",
        "plan/none": "deny",
        "plan/allow": "deny",
        "plan/deny": "deny",
        "auto/none": "allow",
        "auto/allow": "allow",
        "auto/deny": "deny",
      },
    };
    for (const verdict of ["deny", "ask", "allow", undefined] as const) {
      // Placed first in every mode, so nothing built in runs before it.
      await withSteps([fixed(verdict, { before: "network-domain" })], async () => {
        for (const row of rows) {
          const key = `${row.mode}/${row.rules}`;
          const result = await decide(write, writeInput, optionsOf(row));
          if (verdict === undefined) {
            const reference = builtIn.get(key)!;
            assert.equal(result.behavior, reference.behavior, `pass ${key}`);
            assert.equal(result.reason, reference.reason, `pass ${key}`);
            assert.deepEqual(result.resolution?.path, ["fixed", ...(reference.resolution?.path ?? [])], `pass ${key}`);
            continue;
          }
          assert.equal(result.behavior, expected[verdict]![key], `${verdict} ${key}: ${result.reason}`);
          assert.equal(result.resolution?.step, "fixed", `${verdict} ${key}`);
          assert.equal(result.resolution?.source, "sdk");
          assert.equal(result.classifier, false, `${verdict} ${key} never reaches the classifier`);
        }
      });
    }
  });

  await check(
    "a replacement decides in place of the built-in step; a pass falls through to the next step",
    async () => {
      await withSteps([fixed(undefined, { replace: "allow-rules" }, "no-rules")], async () => {
        const result = await decide(write, writeInput, { mode: "default", allow: ["Write"] });
        assert.equal(result.behavior, "ask");
        assert.deepEqual(result.resolution?.path, ["read-only", "deny-rules", "no-rules", "default-ask"]);
      });
      await withSteps([fixed("deny", { replace: "read-only" }, "no-reads")], async () => {
        const result = await decide(read, { file_path: file("a.txt") }, { mode: "default" });
        assert.equal(result.behavior, "deny");
        assert.equal(result.resolution?.step, "no-reads");
      });
      await withSteps([fixed("allow", { replace: "auto-classifier" }, "my-classifier")], async () => {
        const result = await decide(write, writeInput, { mode: "auto" });
        assert.equal(result.behavior, "allow");
        assert.equal(result.classifier, false);
      });
      await withSteps([fixed(undefined, { replace: "default-ask" }, "silent")], async () => {
        const result = await decide(write, writeInput, { mode: "default" });
        assert.equal(result.behavior, "ask", "the final fallback still asks");
      });
    },
  );

  console.log("\n[4] boundaries a custom step cannot get past");

  await check("an allow never beats a deny rule, wherever the step sits", async () => {
    for (const position of [
      { before: "network-domain" },
      { after: "deny-rules" },
      { replace: "default-ask" as const },
    ]) {
      await withSteps([fixed("allow", position, "allow-all")], async () => {
        const settingsDeny = await decide(write, writeInput, { mode: "default", deny: ["Write"] });
        assert.equal(settingsDeny.behavior, "deny");
        if (settingsDeny.resolution?.step === "allow-all") {
          assert.equal(settingsDeny.resolution.boundary?.name, "deny-rules");
        } else {
          assert.equal(settingsDeny.resolution?.step, "deny-rules", "the built-in deny step ran first");
        }
        const sessionDeny = await decide(write, writeInput, {
          mode: "default",
          session: { allow: [], deny: ["Write"] },
        });
        assert.equal(sessionDeny.behavior, "deny");
      });
    }
    await withSteps([fixed("allow", { before: "network-domain" }, "allow-all")], async () => {
      const result = await decide(write, writeInput, { mode: "default", deny: ["Write"] });
      assert.deepEqual(result.resolution, {
        step: "allow-all",
        path: ["allow-all"],
        rule: { rule: "Write", list: "deny", source: "settings" },
        source: "sdk",
        boundary: { name: "deny-rules", overridden: "allow" },
      });
      assert.match(result.reason, /matched deny rule \(permission step "allow-all" returned allow\)/);

      // A deny rule on one subcommand stops the whole command.
      const compound = await decide(
        bash,
        { command: "echo hi && git push origin main" },
        {
          mode: "default",
          deny: ["Bash(git push*)"],
        },
      );
      assert.equal(compound.behavior, "deny");
      assert.equal(compound.resolution?.boundary?.name, "deny-rules");

      // A domain deny rule stops a fetch.
      const fetch = await decide(
        webFetch,
        { url: "https://evil.test/x", prompt: "p" },
        {
          mode: "default",
          deny: ["WebFetch(domain:evil.test)"],
        },
      );
      assert.equal(fetch.behavior, "deny");
    });
    // An ask does not get past a deny rule either.
    await withSteps([fixed("ask", { before: "network-domain" }, "ask-all")], async () => {
      const result = await decide(write, writeInput, { mode: "default", deny: ["Write"] });
      assert.equal(result.behavior, "deny");
      assert.deepEqual(result.resolution?.boundary, { name: "deny-rules", overridden: "ask" });
    });
  });

  await check("an allow never beats Plan Mode, the Auto Mode high-risk list, or a tool that always asks", async () => {
    await withSteps([fixed("allow", { before: "network-domain" }, "allow-all")], async () => {
      const plan = await decide(bash, { command: "touch x" }, { mode: "plan" });
      assert.equal(plan.behavior, "deny");
      assert.equal(plan.resolution?.boundary?.name, "plan-mode");
      const planRead = await decide(read, { file_path: file("a.txt") }, { mode: "plan" });
      assert.equal(planRead.behavior, "allow", "what Plan Mode allows stays allowed");

      const enterPlan = await decide(byName("EnterPlanMode"), {}, { mode: "plan" });
      assert.equal(enterPlan.behavior, "ask", "a Plan Mode ask stays an ask");
      assert.equal(enterPlan.resolution?.boundary?.name, "plan-mode");

      const hard = await decide(bash, { command: "rm -rf build" }, { mode: "auto" });
      assert.equal(hard.behavior, "deny");
      assert.equal(hard.resolution?.boundary?.name, "shell-hard-deny");

      const always = await decide(byName("EnterPlanMode"), {}, { mode: "default" });
      assert.equal(always.behavior, "ask");
      assert.equal(always.resolution?.boundary?.name, "always-ask");
    });
  });

  await check("in an untrusted workspace an allow only approves read-only calls", async () => {
    await withSteps([fixed("allow", { before: "network-domain" }, "allow-all")], async () => {
      const writeCall = await decide(
        write,
        { file_path: path.join(untrustedCwd, "a.txt"), content: "x" },
        {
          mode: "default",
          cwd: untrustedCwd,
        },
      );
      assert.equal(writeCall.behavior, "ask");
      assert.equal(writeCall.resolution?.boundary?.name, "workspace-trust");
      const command = await decide(bash, { command: "npm install left-pad" }, { mode: "default", cwd: untrustedCwd });
      assert.equal(command.behavior, "ask");
      const readCall = await decide(
        read,
        { file_path: path.join(untrustedCwd, "a.txt") },
        {
          mode: "default",
          cwd: untrustedCwd,
        },
      );
      assert.equal(readCall.behavior, "allow");
      const readCommand = await decide(bash, { command: "ls" }, { mode: "default", cwd: untrustedCwd });
      assert.equal(readCommand.behavior, "allow");
      const trusted = await decide(write, writeInput, { mode: "default" });
      assert.equal(trusted.behavior, "allow");
    });
  });

  await check("an allow never approves leaving the sandbox", async () => {
    await withSteps([fixed("allow", { before: "network-domain" }, "allow-all")], async () => {
      const bypass = await decide(
        bash,
        { command: "npm test", dangerouslyDisableSandbox: true },
        {
          mode: "default",
          cwd: sandboxCwd,
        },
      );
      assert.equal(bypass.behavior, "ask");
      assert.equal(bypass.resolution?.boundary?.name, "sandbox");
      const inside = await decide(bash, { command: "npm test" }, { mode: "default", cwd: sandboxCwd });
      assert.equal(inside.behavior, "allow");
    });
  });

  await check("a deny from a custom step always stands", async () => {
    await withSteps([fixed("deny", { replace: "default-ask" }, "deny-rest")], async () => {
      assert.equal((await decide(write, writeInput, { mode: "default" })).behavior, "deny");
      assert.equal((await decide(write, writeInput, { mode: "default", allow: ["Write"] })).behavior, "allow");
    });
  });

  console.log("\n[5] failures deny");

  await check("a step that throws, times out, or returns something invalid denies in every mode", async () => {
    let timedOutSignal: AbortSignal | undefined;
    const failing: Array<[string, PermissionStepDefinition["decide"], RegExp, number?]> = [
      [
        "throws",
        () => {
          throw new Error("boom");
        },
        /failed: boom/,
      ],
      ["rejects", async () => Promise.reject(new Error("later boom")), /failed: later boom/],
      [
        "hangs",
        (_call, context) => {
          timedOutSignal = context.signal;
          return new Promise(() => {});
        },
        /timed out after 50 ms/,
        50,
      ],
      ["word", () => "yes" as never, /invalid result: "yes"/],
      ["number", () => 1 as never, /invalid result/],
      ["behavior", () => ({ behavior: "maybe" }) as never, /behavior must be allow, ask, or deny/],
      ["extra", () => ({ behavior: "allow", why: "x" }) as never, /unknown field "why"/],
      ["reason", () => ({ behavior: "allow", reason: 3 }) as never, /reason must be text/],
      [
        "mutates",
        (call) => {
          (call.input as Record<string, unknown>).file_path = "/etc/passwd";
          return "allow";
        },
        /failed: .*read.only|failed: .*Cannot assign/,
      ],
    ];
    for (const [id, decideFn, reason, timeoutMs] of failing) {
      const step = definePermissionStep({
        id,
        before: "network-domain",
        ...(timeoutMs ? { timeoutMs } : {}),
        decide: decideFn,
      });
      await withSteps([step], async () => {
        for (const mode of MODES) {
          const input = { ...writeInput };
          const result = await decide(write, input, { mode, allow: ["Write"] });
          assert.equal(result.behavior, "deny", `${id} ${mode}`);
          assert.match(result.reason, reason, `${id} ${mode}`);
          assert.equal(result.resolution?.step, id);
          assert.equal(result.resolution?.source, "sdk");
          assert.deepEqual(input, writeInput, "the call's own input is unchanged");
        }
      });
    }
    assert.equal(timedOutSignal?.aborted, true, "the signal fires when the time runs out");
  });

  await check("a step still running when its runtime closes denies the call", async () => {
    let started = false;
    const scope = createRuntimeScope();
    const pending = runInRuntimeScope(scope, async () => {
      registerDefinedPermissionSteps([
        definePermissionStep({
          id: "slow",
          before: "network-domain",
          decide: () => {
            started = true;
            return new Promise(() => {});
          },
        }),
      ]);
      return decide(write, writeInput, { mode: "default", allow: ["Write"] });
    });
    while (!started) await new Promise((resolve) => setTimeout(resolve, 5));
    await disposeRuntimeScope(scope);
    const result = await pending;
    assert.equal(result.behavior, "deny");
    assert.match(result.reason, /the runtime was disposed/);
  });

  console.log("\n[6] what a step sees");

  await check("the step gets a frozen copy of the call and the public context only", async () => {
    let seen: { call: PermissionStepCall; context: PermissionStepContext } | undefined;
    await withSteps(
      [
        definePermissionStep({
          id: "observe",
          before: "network-domain",
          decide: (call, context) => {
            seen = { call, context };
          },
        }),
      ],
      async () => {
        await decide(bash, { command: "git status" }, { mode: "default" });
      },
    );
    assert.ok(seen);
    assert.deepEqual(Object.keys(seen.context).sort(), ["cwd", "sessionId", "signal", "toolUseId"]);
    assert.equal(seen.context.cwd, cwd);
    assert.equal(seen.context.sessionId, "session-1");
    assert.equal(seen.context.toolUseId, "toolu_1");
    assert.ok(Object.isFrozen(seen.context) && Object.isFrozen(seen.call) && Object.isFrozen(seen.call.input));
    assert.deepEqual(seen.call, {
      toolName: "Bash",
      input: { command: "git status" },
      mode: "default",
      readOnly: false,
      capabilities: {
        reads: "any",
        writes: "any",
        exec: "shell",
        commandSyntax: "posix",
        network: true,
        alwaysAsk: false,
        coordination: false,
      },
      targets: { paths: [], command: "git status" },
      readOnlyCommand: true,
      summary: seen.call.summary,
      risk: seen.call.risk,
    });
    assert.equal(typeof seen.call.summary, "string");
  });

  console.log("\n[7] sessions and sub-agents");

  await check("a session's calls and its sub-agent's calls go through the runtime's steps", async () => {
    const seen: Array<{ tool: string; sessionId: string | null; toolUseId: string | null; path: string }> = [];
    const guard = definePermissionStep({
      id: "notes-only",
      description: "Writes only under notes/.",
      before: "read-only",
      decide: (call, context) => {
        if (call.toolName !== "Write") return undefined;
        seen.push({
          tool: call.toolName,
          sessionId: context.sessionId,
          toolUseId: context.toolUseId,
          path: String(call.targets.paths[0] ?? ""),
        });
        const inNotes = call.targets.paths.every((target) =>
          path.resolve(context.cwd, target).startsWith(path.join(context.cwd, "notes") + path.sep),
        );
        return inNotes ? "allow" : { behavior: "deny", reason: "writes go under notes/" };
      },
    });
    const runtime = await sdk.createAgentRuntime({ cwd, services: false, permissionSteps: [guard] });
    try {
      const session = await runtime.createSession({ persist: false });
      const events: import("../sdk/index.js").SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      fixture.script([
        { kind: "tool", name: "Write", input: { file_path: file("outside.txt"), content: "x" } },
        { kind: "tool", name: "Write", input: { file_path: file("notes/ok.md"), content: "x" } },
        { kind: "text", text: "done" },
      ]);
      assert.equal((await session.send("Write some notes")).reason, "completed");
      const completed = () => events.flatMap((event) => (event.type === "tool_completed" ? [event] : []));
      assert.match(String(completed()[0]?.result.content), /Permission denied for Write: writes go under notes\//);
      assert.equal(await readFile(file("notes/ok.md"), "utf8"), "x");
      assert.equal(seen.length, 2);
      assert.equal(seen[0]!.sessionId, session.id);
      assert.equal(seen[0]!.toolUseId, completed()[0]?.toolUseId);

      // A deny rule the session picks up right away; the sub-agent runs under it.
      await runtime.writeConfig("user", "deny", ["Write"]);
      fixture.script([
        {
          kind: "tool",
          name: "Agent",
          input: { description: "write", prompt: "Write the secret note", subagent_type: "general-purpose" },
        },
        { kind: "tool", name: "Write", input: { file_path: file("notes/secret.md"), content: "x" } },
        { kind: "text", text: "sub-agent done" },
        { kind: "text", text: "done" },
      ]);
      assert.equal((await session.send("Delegate the secret note")).reason, "completed");
      assert.equal(seen.length, 3, "the sub-agent's call went through the step");
      assert.ok(seen[2]!.sessionId?.startsWith(`${session.id}/agent-general-purpose-`), seen[2]!.sessionId ?? "");
      // The step allows a path under notes/, but the parent's deny rule wins.
      await assert.rejects(readFile(file("notes/secret.md"), "utf8"));
      await session.close();
    } finally {
      await runtime.dispose();
    }
  });
}

try {
  await main();
  console.log(`\n[pass] custom permission steps verified (${passed} checks)`);
} finally {
  await fixture.close();
  // Windows cannot remove the process's working directory.
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
