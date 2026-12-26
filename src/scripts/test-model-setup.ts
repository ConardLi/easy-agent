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
const start = () => createAgentRuntime({ cwd, services: false, trust: "session", logger: { warn() {}, error() {} } });
let runtime = await start();
const settings = () => readFile(join(home, ".easy-agent", "settings.json"), "utf8");
try {
  let saves = 0;
  let approve = true;
  const calls: string[] = [];
  const session = await runtime.createSession({
    persist: false,
    handlers: {
      permission(request) {
        assert.equal(request.toolName, "ConnectModel");
        return { decision: "allow_once" };
      },
      question(request) {
        const q = request.questions[0]!;
        if (q.header === "Model") return { answers: { [q.question]: FIXTURE_MODEL } };
        saves++;
        assert.equal(q.header, "Save model");
        assert.match(q.question, /forced tools ok/);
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
      { kind: "tool", name: "check_connection", input: {} },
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
  prepare();
  approve = false;
  await run({ ...setup, model: "different", profileId: "other" });
  assert.match(last(), /Cancelled/);
  assert.equal(await settings(), saved);
  assert.equal(provider.remaining(), 0);
  console.log("✓ Reconnection and refusal preserve settings.");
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
} finally {
  await runtime.dispose();
  await Promise.all([agent.close(), provider.close()]);
  await rm(home, { recursive: true, force: true });
}
