/** Empty-project, two-provider acceptance test. Every server and credential is local to this process. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "ea-setup-"));
const cwd = join(home, "empty");
await mkdir(cwd);
for (const name of Object.keys(process.env)) if (/^(EASY_AGENT_|ANTHROPIC_)/.test(name)) delete process.env[name];
process.env.HOME = process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.env.EASY_AGENT_CREDENTIAL_STORE = "file";
const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const { createAgentRuntime } = await import("../sdk/index.js");
const agent = createAnthropicFixture();
const provider = createAnthropicFixture();
await agent.start(home);
await provider.start();
process.env.EA_TEST_MODEL_URL = provider.baseURL;
const start = () => createAgentRuntime({ cwd, services: false, trust: "session", logger: { warn() {}, error() {} } });
let runtime = await start();
const settings = () => readFile(join(home, ".easy-agent", "settings.json"), "utf8");
try {
  let saves = 0;
  let confirmations = 0;
  let approve = true;
  let concurrentSave = false;
  const calls: string[] = [];
  const session = await runtime.createSession({
    persist: false,
    handlers: {
      permission(request) {
        assert.equal(request.toolName, "ConnectModel");
        confirmations++;
        assert.equal(request.sessionGrant, undefined);
        assert.ok(request.summary.includes(provider.baseURL));
        assert.equal(request.connection?.endpoint, new URL(provider.baseURL).href);
        assert.doesNotMatch(JSON.stringify(request.connection), /local-fake-key/);
        assert.match(request.summary, /three billable requests/);
        if (request.connection?.model) assert.match(request.summary, /ordinary tool check is inconclusive/);
        assert.doesNotMatch(request.summary, /local-fake-key/);
        return { decision: approve ? "allow_once" : "deny" };
      },
      async question(request) {
        const q = request.questions[0]!;
        if (q.header === "Model") return { answers: { [q.question]: FIXTURE_MODEL } };
        saves++;
        assert.equal(q.header, "Save model");
        if (!concurrentSave) assert.match(q.question, /forced tools ok/);
        if (concurrentSave)
          await runtime.saveModels({
            scope: "user",
            profiles: { race: fixtureProfile(provider.baseURL, "user-choice") },
          });
        return { answers: { [q.question]: approve ? "Save" : "Cancel" } };
      },
    },
  });
  session.subscribe((event) => {
    if (event.type === "tool_started") calls.push(event.name);
  });
  const before = await settings();
  agent.script([
    { kind: "tool", name: "ModelInfo", input: {} },
    { kind: "text", text: "Settings → Models" },
  ]);
  await session.send("Where are the current model settings?");
  const last = () => JSON.stringify(agent.requests.at(-1)!.body.messages);
  assert.match(last(), /workspaceDefault/);
  assert.match(last(), /profileSource/);
  assert.doesNotMatch(last(), /fixture-token/);
  assert.equal(await settings(), before);
  assert.equal(provider.requests.length, 0);
  assert.equal(agent.requests.length, 2);
  assert.deepEqual(calls, ["ModelInfo"]);
  const setup = {
    baseURL: provider.baseURL,
    protocol: "anthropic",
    credential: "provided",
    profileId: "second",
    makeDefault: true,
  };
  const run = async (input: Record<string, unknown>) => {
    const n = agent.requests.length;
    agent.script([
      { kind: "tool", name: "ConnectModel", input },
      { kind: "text", text: "Complete" },
    ]);
    await session.send("Connect " + provider.baseURL + " API_KEY=local-fake-key and make it my default");
    assert.equal(agent.requests.length - n, 2);
    assert.equal(agent.remaining(), 0);
    assert.equal(calls.includes("Bash"), false);
  };
  const prepare = () =>
    provider.script([
      { kind: "text", text: "OK" },
      { kind: "tool", name: "check_connection", input: {} },
      concurrentSave
        ? { kind: "text", text: "No forced tool available" }
        : { kind: "tool", name: "check_connection", input: {} },
    ]);
  prepare();
  await run(setup);
  assert.match(last(), /Saved and read back second/);
  assert.equal(saves, 1);
  assert.deepEqual(calls, ["ModelInfo", "ConnectModel"]);
  assert.deepEqual(
    provider.requests.map((r) => r.body.model),
    [FIXTURE_MODEL, FIXTURE_MODEL, FIXTURE_MODEL],
  );
  assert.equal((await runtime.readConfig()).models.defaultModel, "second");
  assert.doesNotMatch(await settings(), /local-fake-key/);
  console.log(
    "✓ Empty workspace: setup used 2 main requests, 0 Bash, 3 selected-model checks and 1 save confirmation.",
  );
  const saved = await settings();
  await run({ ...setup, model: FIXTURE_MODEL });
  assert.match(last(), /Already configured/);
  assert.equal(saves, 1);
  assert.equal(provider.requests.length, 3);
  assert.equal(await settings(), saved);
  approve = false;
  await run({ ...setup, model: "different", profileId: "other" });
  assert.match(last(), /Permission denied/);
  assert.equal(provider.requests.length, 3, "refusal before verification sends nothing");
  assert.equal(await settings(), saved);
  assert.equal(provider.remaining(), 0);
  console.log("✓ Reconnection and refusal preserve settings.");
  approve = true;
  const beforeConfirm = confirmations;
  prepare();
  await run({ ...setup, model: "different", profileId: "other", credential: "none", makeDefault: false });
  assert.match(last(), /Saved and read back other/);
  assert.equal(confirmations, beforeConfirm + 1);
  assert.equal(saves, 1, "an exact model with successful checks uses one combined confirmation");
  assert.equal((await runtime.readConfig()).models.defaultModel, "second");
  const beforeOptional = provider.requests.length;
  provider.script([
    { kind: "text", text: "OK" },
    { kind: "text", text: "Plain reply instead of a tool call" },
    { kind: "tool", name: "check_connection", input: {} },
  ]);
  await run({ ...setup, model: "optional", profileId: "optional", credential: "none", makeDefault: false });
  assert.match(last(), /tools inconclusive, forced tools ok.*Saved and read back optional/);
  assert.equal(confirmations, beforeConfirm + 2);
  assert.equal(provider.requests.length, beforeOptional + 3);
  assert.equal(saves, 1, "the exact preview covers an inconclusive ordinary call when the forced call succeeds");
  assert.deepEqual(JSON.parse(await settings()).models.optional.discovery.verified, { forcedTools: true });

  provider.script([
    { kind: "text", text: "OK" },
    { kind: "error", status: 400, message: "tools not supported" },
    { kind: "tool", name: "check_connection", input: {} },
  ]);
  await run({ ...setup, model: "unsupported", profileId: "limited", credential: "none", makeDefault: false });
  assert.match(last(), /tools unsupported, forced tools ok.*Saved and read back limited/);
  assert.equal(saves, 2, "explicit lack of ordinary tool support still needs a save decision");
  assert.equal(JSON.parse(await settings()).models.limited.discovery.verified.tools, false);
  assert.equal((await runtime.readConfig()).models.defaultModel, "second");
  concurrentSave = true;
  prepare();
  await run({ ...setup, profileId: "race", model: "concurrent" });
  assert.match(last(), /Save failed/);
  assert.equal(saves, 3, "an inconclusive forced call still needs a fresh confirmation");
  assert.equal(provider.remaining(), 0);
  assert.equal(JSON.parse(await settings()).models.race.model, "user-choice");
  assert.equal((await runtime.readConfig()).models.defaultModel, "second");
  assert.equal(
    Object.keys(JSON.parse(await readFile(join(home, ".easy-agent", "credentials.json"), "utf8"))).length,
    1,
  );
  console.log("✓ A competing save during confirmation wins without changing the default or retaining an unused key.");
  await runtime.dispose();
  runtime = await start();
  assert.equal(await runtime.resolveModel(), "second");
  const first = await runtime.createSession({ persist: false });
  provider.script([{ kind: "text", text: "new provider online" }]);
  await first.send("ping");
  assert.equal(provider.remaining(), 0);
  assert.equal(provider.requests.at(-1)!.body.model, FIXTURE_MODEL);
  console.log("✓ New default answered after restarting the runtime.");

  const example = fixtureProfile(provider.baseURL, "x");
  await Promise.all(
    ["first", "another"].map((name) => runtime.saveModels({ scope: "user", profiles: { [name]: example } })),
  );
  const config = await settings();
  const models = JSON.parse(config).models;
  assert.ok(models.first && models.another && models.second);
  await assert.rejects(
    runtime.saveModels({
      scope: "user",
      profiles: { fine: example, first: { ...example, model: "conflict" } },
      defaultModel: "fine",
    }),
    /already exists/,
  );
  await assert.rejects(
    runtime.saveModels({ scope: "user", profiles: { bad: { ...example, apiKey: "[redacted]" } } }),
    /no stored/,
  );
  await assert.rejects(
    runtime.saveModels({
      scope: "user",
      profiles: { first: { ...example, apiKey: "[redacted]", baseURL: agent.baseURL } },
      replace: true,
    }),
    /credentials/,
  );
  assert.equal(await settings(), config);
  await runtime.saveModels({
    scope: "user",
    profiles: { first: { ...example, model: "renamed", apiKey: "[redacted]" } },
    replace: true,
  });
  assert.equal(JSON.parse(await settings()).models.first.apiKey, example.apiKey);
  console.log("✓ Locked merge, conflict rollback, missing and redacted keys.");
  const displayName = "日常写作";
  const redacted = { ...example, apiKey: "[redacted]" };
  await runtime.saveModels({
    scope: "user",
    profiles: { another: { ...redacted, displayName: " " + displayName + " " } },
    replace: true,
  });
  const named = await runtime.readConfig();
  assert.deepEqual(JSON.parse(await settings()).models.another, { ...example, displayName });
  assert.equal(named.models.profiles.another?.displayName, displayName);
  assert.equal(named.models.profiles.another?.model, example.model);
  assert.equal(named.models.defaultModel, "second");
  const namedSession = await runtime.createSession({ model: "another", persist: false });
  assert.equal(namedSession.getState().model, "another");
  provider.script([{ kind: "text", text: "online" }]);
  await namedSession.send("ping");
  await namedSession.close();
  assert.equal(provider.requests.at(-1)!.body.model, example.model);
  assert.doesNotMatch(JSON.stringify(provider.requests.at(-1)!.body), /日常写作|displayName/);
  await runtime.saveModels({ scope: "local", profiles: { another: { ...example, model: "other-target" } } });
  assert.equal((await runtime.readConfig()).models.profiles.another?.displayName, undefined);
  await runtime.saveModels({ scope: "local", profiles: {}, remove: ["another"] });
  assert.equal((await runtime.readConfig()).models.profiles.another?.displayName, displayName);
  await runtime.saveModels({ scope: "user", profiles: { another: redacted }, replace: true });
  assert.equal((await runtime.readConfig()).models.profiles.another?.displayName, undefined);
  assert.deepEqual(JSON.parse(await settings()).models.another, example);
  console.log("✓ Display names persist and clear without changing model IDs, credentials or request bodies.");
  const prior = await settings();
  for (const baseURL of ["typo", "ftp://example.org", "https://user@example.org", "https://example.org?x=1"]) {
    await assert.rejects(
      runtime.saveModels({ scope: "user", replace: true, profiles: { second: { ...example, baseURL } } }),
      /baseURL/,
    );
    assert.equal(await settings(), prior);
  }
  const ref = "${EA_TEST_MODEL_URL}";
  await runtime.saveModels({ scope: "local", profiles: { onlyHere: { ...example, baseURL: ref } } });
  assert.equal((await runtime.readConfig()).models.profiles.onlyHere!.baseURL, provider.baseURL);
  for (const scope of ["user", "project"] as const)
    await assert.rejects(runtime.saveModels({ scope, profiles: {}, defaultModel: "onlyHere" }), /destination scope/);
  assert.equal(await settings(), prior);
  await runtime.saveModels({ scope: "local", profiles: {}, defaultModel: "first" });
  assert.equal(await runtime.resolveModel(), "first");
  console.log("✓ Invalid destinations preserve the working endpoint, and defaults can only refer to visible layers.");
  await runtime.saveModels({ scope: "local", profiles: {}, defaultModel: null });
  const handles = Object.keys(JSON.parse(await settings()).models);
  await runtime.saveModels({ scope: "user", profiles: {}, remove: handles, defaultModel: null });
  assert.equal(await runtime.resolveModel(), "onlyHere");
  const { connectModelTool } = await import("../tools/modelTools.js");
  const priorRequests = provider.requests.length;
  const result = await connectModelTool.call(
    { ...setup, credential: "none", model: "new", makeDefault: false },
    { cwd, requestUserQuestion: async () => assert.fail("No cross-scope preview") },
  );
  assert.match(String(result.content), /specific to this workspace/);
  assert.equal(provider.requests.length, priorRequests);
  assert.equal(JSON.parse(await settings()).model, undefined);
  console.log("✓ In-chat setup stops before probing when the implicit default would escape the workspace.");
} finally {
  await runtime.dispose();
  await Promise.all([agent.close(), provider.close()]);
  await rm(home, { recursive: true, force: true });
}
