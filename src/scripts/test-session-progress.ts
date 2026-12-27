/** Real dispatch counts against controllable, loopback-only providers. */
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const home = await mkdtemp(join(tmpdir(), "eagent-progress-"));
const cwd = join(home, "workspace");
await mkdir(cwd);
process.env.HOME = process.env.USERPROFILE = home;
for (const key of Object.keys(process.env)) if (key.startsWith("EASY_AGENT_")) delete process.env[key];
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.env.EASY_AGENT_CREDENTIAL_STORE = "file";
const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
const { createAgentRuntime, defineTool } = await import("../sdk/index.js");
const { runInScopeOf } = await import("../sdk/session.js");
const { registerAsyncAgent } = await import("../state/asyncAgentStore.js");
const { enqueuePendingNotification } = await import("../state/notificationStore.js");
const { controlAction } = await import("../sdk/session/controlInput.js");
const started: string[] = [];
const pending = new Map<string, () => void>();
const schema = { type: "object" as const, properties: { id: { type: "string" } }, required: ["id"] };
const read = defineTool<{ id: string }>({
  name: "ReadPhase",
  description: "Hold one read until released.",
  readOnly: true,
  concurrencySafe: true,
  inputSchema: schema,
  capabilities: {},
  async call({ id }) {
    started.push(id);
    await new Promise<void>((resolve) => pending.set(id, resolve));
    pending.delete(id);
    return id;
  },
});
const write = defineTool<{ id: string }>({
  name: "RecordPhase",
  description: "Append one line.",
  inputSchema: schema,
  capabilities: { writes: "workspace" },
  async call({ id }) {
    started.push(id);
    await appendFile(join(cwd, "journal"), id + "\n");
    return id;
  },
});
const runtime = await createAgentRuntime({
  cwd,
  trust: "session",
  services: false,
  tools: [read, write],
  logger: { warn() {}, error() {} },
});
after(async () => {
  for (const release of pending.values()) release();
  await runtime.dispose();
  await fixture.close();
  await rm(home, { force: true, recursive: true });
});
const open = () =>
  runtime.createSession({ persist: false, handlers: { permission: () => ({ decision: "allow_once" }) } });
const phase = (id: string) => ({ name: "ReadPhase", input: { id } });
const record = (id: string) => ({ name: "RecordPhase", input: { id } });
async function until(fn: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("Timeout: " + fn.toString());
    await sleep(5);
  }
}
test("only standalone progress and control phrases are local", () => {
  for (const text of ["现在进度怎么样了？", "进展如何？", "做到哪一步了", "status?", "any updates?"])
    assert.equal(controlAction(text), "progress");
  for (const text of [
    "现在进度怎么样了？顺便跑测试",
    "stop the server",
    "暂停按钮是什么意思",
    "不要停止",
    "stop?",
    "取消？",
    "继续分析",
    "先暂停按钮的动画",
    "Make a progress report.",
  ])
    assert.equal(controlAction(text), undefined);
});
test("a slow model can be paused without dropping, rerunning or leaking control inputs", async () => {
  const session = await open();
  const initial = fixture.requests.length;
  fixture.script([
    { kind: "tool", ...record("one"), delayMs: 120 },
    { kind: "text", text: "Done" },
  ]);
  const turn = session.send("Record once.");
  await until(() => fixture.requests.length > initial);
  const progress = await session.insert("进展如何？");
  assert.equal(progress.control?.action, "progress");
  assert.equal(progress.control.progress.models, 1);
  assert.equal((await session.send("暂停一下")).control?.progress.state, "paused");
  await until(() => session.getProgress().steps.some((s) => s.state === "queued"));
  assert.deepEqual(started, []);
  assert.equal(fixture.requests.length, initial + 1);
  const other = await open();
  assert.equal(other.getProgress().state, "idle");
  assert.equal(other.control("status?"), null);
  await other.close();
  assert.equal((await session.insert("继续")).control?.action, "continue");
  assert.equal((await turn).reason, "completed");
  assert.equal(session.getProgress().completed, 1);
  assert.equal(fixture.requests.length, initial + 2);
  assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)?.messages), /进展如何|暂停一下|继续/);
  assert.equal(await readFile(join(cwd, "journal"), "utf8"), "one\n");
  await session.close();
});
test("parallel reads finish during pause, the next write runs exactly once, and ordinary insert and queue keep their order", async () => {
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([
    { kind: "tools", calls: [phase("left"), phase("right"), record("next")] },
    { kind: "text", text: "Done" },
    { kind: "text", text: "Queued" },
  ]);
  const turn = session.send("Do steps");
  await until(() => pending.size === 2);
  session.pause();
  const insertion = session.insert("Include the summary");
  const queued = session.send("After that", { queue: true });
  pending.get("left")!();
  await until(() => session.getProgress().completed === 1);
  const live = session.getProgress();
  assert.equal(live.steps.filter((s) => s.state === "running").length, 1);
  pending.get("right")!();
  await until(() => session.getProgress().completed === 2);
  assert.equal(fixture.requests.length, n + 1);
  assert.ok(!started.includes("next"));
  session.resume();
  session.resume();
  assert.equal((await insertion).outcome, "inserted");
  await turn;
  await queued;
  assert.equal(await readFile(join(cwd, "journal"), "utf8"), "one\nnext\n");
  assert.match(JSON.stringify(fixture.requests[n + 1]!.messages.at(-1)), /Include the summary/);
  assert.match(JSON.stringify(fixture.requests[n + 2]!.messages.at(-1)), /After that/);
  await session.close();
});
test("approval while paused does not start the write, and cancelling dismisses pending approval", async () => {
  for (const cancel of [false, true]) {
    const session = await runtime.createSession({ persist: false });
    const id = cancel ? "refused" : "approved";
    fixture.script([
      { kind: "tool", ...record(id) },
      { kind: "text", text: "Done" },
    ]);
    const turn = session.send("Save the result.");
    await until(() => session.getProgress().waiting.includes("permission"));
    const request = session.getState().pendingRequests[0]!;
    session.pause();
    if (cancel) {
      const stopped = await session.insert("停下来！");
      assert.equal(stopped.control?.action, "cancel");
      assert.equal(session.respond(request.id, { decision: "allow_once" }), "stale");
      assert.equal((await turn).reason, "aborted");
      assert.equal(session.getProgress().state, "cancelled");
      assert.ok(!started.includes(id));
    } else {
      session.respond(request.id, { decision: "allow_once" });
      await sleep(30);
      assert.ok(!started.includes(id));
      session.resume();
      await turn;
      assert.equal(started.filter((s) => s === id).length, 1);
    }
    await session.close();
  }
});
test("cancel holds late results, queued input and background wakeups in the owning session", async () => {
  const a = await open();
  const b = await open();
  const add = (id: string) =>
    registerAsyncAgent({ agentId: id, agentType: "test", prompt: "", outputFile: join(cwd, id) });
  const child = runInScopeOf(a, () => add("mine"));
  const sibling = runInScopeOf(b, () => add("sibling"));
  const n = fixture.requests.length;
  fixture.script([{ kind: "tools", calls: [phase("late"), record("must-not-start")] }]);
  const turn = a.send("Read first.");
  await until(() => pending.has("late"));
  a.pause();
  const insertion = a.insert("Extra step");
  const queued = a.send("Queued step", { queue: true });
  const cancelling = a.cancel();
  assert.equal(cancelling.state, "cancelling");
  assert.ok(cancelling.steps.some((s) => s.name === "ReadPhase" && s.state === "running"));
  assert.equal(child.abortController.signal.aborted, true);
  assert.equal(sibling.abortController.signal.aborted, false);
  pending.get("late")!();
  assert.equal((await turn).reason, "aborted");
  assert.equal((await insertion).outcome, "blocked");
  assert.equal((await queued).reason, "aborted");
  runInScopeOf(a, () => enqueuePendingNotification({ mode: "task-notification", text: "<task-notification/>" }));
  await sleep(60);
  assert.equal(fixture.requests.length, n + 1);
  assert.ok(!started.includes("must-not-start"));
  b.cancel();
  await a.close();
  await b.close();
});

test("a verified connection answers status and stop without automatically probing another model", async () => {
  const provider = createAnthropicFixture();
  await provider.start();
  const checks = () =>
    provider.script([
      { kind: "text", text: "OK" },
      { kind: "tool", name: "check_connection", input: {} },
      { kind: "tool", name: "check_connection", input: {} },
    ]);
  const connect = (model: string) => ({
    name: "ConnectModel",
    input: { protocol: "anthropic", baseURL: provider.baseURL, credential: "none", model },
  });
  let approvals = 0;
  const session = await runtime.createSession({
    persist: false,
    handlers: {
      permission: () => {
        approvals++;
        return { decision: "allow_once" };
      },
      question: (request) => ({ answers: { [request.questions[0]!.question]: "Save" } }),
    },
  });
  try {
    const before = fixture.requests.length;
    fixture.script([
      { kind: "tool", ...connect("selected") },
      { kind: "tool", ...connect("unsolicited"), delayMs: 600 },
    ]);
    checks();
    const first = session.send("Connect only the selected model.");
    await until(() => fixture.requests.length === before + 2);
    const reply = await session.insert("现在进度如何？");
    assert.equal(reply.control?.progress.completed, 1);
    assert.equal((await runtime.readConfig()).models.profiles.selected?.model, "selected");
    assert.equal((await session.insert("停止")).control?.action, "cancel");
    assert.equal((await first).reason, "aborted");
    assert.deepEqual(
      provider.requests.map((r) => r.body.model),
      ["selected", "selected", "selected"],
    );
    assert.equal(approvals, 1);
    // A fresh user instruction can opt into one more connection. The same
    // model response cannot silently expand it into a batch or suppress other work.
    fixture.script([
      {
        kind: "tools",
        calls: [connect("extra"), connect("unsolicited"), { name: "Glob", input: { pattern: "*.txt" } }],
      },
      { kind: "text", text: "Saved extra." },
    ]);
    checks();
    const next = await session.send("Connect extra, then list text files.");
    assert.equal(next.reason, "completed");
    assert.equal(provider.requests.length, 6);
    assert.equal(approvals, 2);
    assert.ok(session.getProgress().steps.some((s) => s.name === "Glob" && s.state === "completed"));
    assert.equal((await runtime.readConfig()).models.profiles.unsolicited, undefined);
  } finally {
    await session.close();
    await provider.close();
  }
});

test("cancel settles outstanding SDK approval handlers and late answers cannot run the tool", async () => {
  let answer: (() => void) | undefined;
  const session = await runtime.createSession({
    persist: false,
    handlers: {
      permission: () =>
        new Promise((resolve) => {
          answer = () => resolve({ decision: "allow_once" });
        }),
    },
  });
  try {
    fixture.script([{ kind: "tool", ...record("late-handler") }]);
    const turn = session.send("Wait for approval");
    await until(() => Boolean(answer));
    session.pause();
    assert.equal(session.control("cancel", "a-previous-turn")?.action, "progress");
    assert.equal(session.getProgress().state, "paused");
    assert.deepEqual(session.getProgress().waiting, ["permission"]);
    session.cancel();
    await until(() => !session.getState().busy);
    answer!();
    assert.equal((await turn).reason, "aborted");
    assert.ok(!started.includes("late-handler"));
    assert.equal(session.getProgress().waiting.length, 0);
  } finally {
    answer?.();
    await session.close();
  }
});
