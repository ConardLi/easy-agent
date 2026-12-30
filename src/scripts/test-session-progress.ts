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
    if (id === "failed-read") throw new Error("controlled read failure");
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

test("safe calls refill a free slot, honor pause and cancellation, and stay behind write barriers", async () => {
  for (const cancel of [true, false]) {
    const session = await open();
    const ids = Array.from({ length: 11 }, (_, i) => `batch-${cancel}-${i}`);
    if (!cancel) ids[9] = "failed-read";
    const writeId = `commit-${cancel}`;
    const after = `observe-${cancel}`;
    const n = fixture.requests.length;
    const calls = [...ids.map(phase), record(writeId), phase(after)];
    fixture.script([{ kind: "tools", calls }, ...(cancel ? [] : [{ kind: "text" as const, text: "Done" }])]);
    const turn = session.send("Read, commit and observe.");
    try {
      // Hold the first ten calls. Free exactly one slot while the session is paused.
      await until(() => ids.slice(0, 10).every((id) => pending.has(id)));
      assert.equal(pending.size, 10);
      session.pause();
      pending.get(ids[9])!();
      await until(() => session.getProgress().steps.some((step) => step.state === (cancel ? "completed" : "failed")));
      assert.ok(!started.includes(ids[10]));
      if (cancel) {
        session.cancel();
        for (const release of pending.values()) release();
        assert.equal((await turn).reason, "aborted");
        assert.ok([ids[10], writeId, after].every((id) => !started.includes(id)));
        continue;
      }
      session.resume();
      // The nine siblings cannot settle until explicitly released below.
      await until(() => pending.has(ids[10]));
      assert.equal(pending.size, 10);
      pending.get(ids[10])!();
      await until(() => session.getProgress().completed === 1);
      assert.ok(!started.includes(writeId));
      assert.ok(!started.includes(after));
      for (const release of pending.values()) release();
      await until(() => pending.has(after));
      assert.equal(started.filter((id) => id === writeId).length, 1);
      assert.ok((await readFile(join(cwd, "journal"), "utf8")).endsWith(writeId + "\n"));
      pending.get(after)!();
      assert.equal((await turn).reason, "completed");
      const messages = fixture.requests[n + 1]!.messages as {
        content: { type: string; id?: string; tool_use_id?: string }[];
      }[];
      const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      const uses = blocks.filter((b) => b.type === "tool_use");
      const results = blocks.filter((b) => b.type === "tool_result");
      assert.equal(uses.length, calls.length);
      assert.deepEqual(
        results.map((r) => r.tool_use_id),
        uses.map((u) => u.id),
      );
    } finally {
      if (session.getState().busy) session.cancel();
      for (const release of pending.values()) release();
      await turn;
      await session.close();
    }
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

test("a submission uses one monotonic budget, including child work, with one advisory", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { currentDispatch, SessionControl } = await import("../core/sessionControl.js");
  let now = 100;
  const deadline = new TurnDeadline(1000, () => now);
  const control = new SessionControl(() => {});
  const child = control.run("first", () => currentDispatch()!, deadline);
  assert.equal(deadline.takeReminder(), undefined);
  now += 750;
  assert.match(deadline.takeReminder()!, /required checks/);
  assert.equal(deadline.takeReminder(), undefined);
  const next = control.run("next", () => currentDispatch()!);
  now += 250;
  assert.equal(child.cancelled, true);
  assert.equal(next.cancelled, false);
  assert.equal(deadline.remainingMs, 0);
  assert.equal(deadline.takeReminder(), undefined);
});

test("expired notifications wait for explicit input, without borrowing an unrelated wake-up", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { SessionControl } = await import("../core/sessionControl.js");
  const { peekPendingNotifications } = await import("../state/notificationStore.js");
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([
    { kind: "text", text: "Seen" },
    { kind: "text", text: "Ready" },
  ]);
  const owner = new SessionControl(() => {});
  let now = 0;
  const deadline = new TurnDeadline(1000, () => now);
  const notify = (text: string) => enqueuePendingNotification({ mode: "task-notification", text });
  runInScopeOf(session, () => {
    owner.run("parent", () => notify("finished-before-timeout"), deadline);
    now = 1000;
    owner.run("parent", () => notify("late-report"), deadline);
  });
  await sleep(40);
  assert.equal(fixture.requests.length, n);
  assert.equal((await session.send("")).turnId, null);
  runInScopeOf(session, () => notify("unrelated-job"));
  await until(() => fixture.requests.length === n + 1);
  await session.waitForIdle();
  const automatic = JSON.stringify(fixture.requests[n]?.messages);
  assert.match(automatic, /unrelated-job/);
  assert.doesNotMatch(automatic, /finished-before-timeout|late-report/);
  assert.deepEqual(
    runInScopeOf(session, () => peekPendingNotifications().map((item) => item.text)),
    ["finished-before-timeout", "late-report"],
  );
  await session.send("Review the reports.");
  assert.match(JSON.stringify(fixture.requests[n + 1]?.messages), /finished-before-timeout.*late-report/);
  await session.close();
});

test("a fresh session cannot use a previous session's live lead mailbox budget", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { SessionControl } = await import("../core/sessionControl.js");
  const { createSessionScope, runInSessionScope } = await import("../state/sessionScope.js");
  const { TEAM_LEAD_NAME } = await import("../utils/teamHelpers.js");
  const { drainUnreadMessages, nextLeadMailboxBatch, writeToMailbox } = await import("../utils/teammateMailbox.js");
  const team = "restored-team";
  const owner = new SessionControl(() => {});
  const deadline = new TurnDeadline(1000, () => 0);
  const write = (text: string) =>
    writeToMailbox(TEAM_LEAD_NAME, { from: "worker", text, timestamp: new Date().toISOString() }, team);
  await runInSessionScope(createSessionScope(), () => owner.run("original", () => write("timed"), deadline));
  await runInSessionScope(createSessionScope(), async () => {
    assert.equal(nextLeadMailboxBatch(team), undefined);
    assert.deepEqual(await drainUnreadMessages(TEAM_LEAD_NAME, team, { deadline }), []);
    await write("untimed");
    const automatic = await drainUnreadMessages(TEAM_LEAD_NAME, team, nextLeadMailboxBatch(team));
    assert.deepEqual(
      automatic.map((message) => message.text),
      ["untimed"],
    );
    const explicit = await drainUnreadMessages(TEAM_LEAD_NAME, team);
    assert.deepEqual(
      explicit.map((message) => message.text),
      ["timed"],
    );
  });
});

test("lead mailbox wakes only within its submission and preserves late mail for explicit input", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { SessionControl } = await import("../core/sessionControl.js");
  const { setActiveTeam, clearActiveTeam } = await import("../state/teamContext.js");
  const { TEAM_LEAD_NAME, getTeamFilePath } = await import("../utils/teamHelpers.js");
  const { readMailbox, writeToMailbox } = await import("../utils/teammateMailbox.js");
  const session = await open();
  const teamName = "timed-team";
  const owner = new SessionControl(() => {});
  const n = fixture.requests.length;
  fixture.script(Array.from({ length: 4 }, () => ({ kind: "text" as const, text: "Received" })));
  const sendMail = (text: string, deadline?: InstanceType<typeof TurnDeadline>) =>
    runInScopeOf(session, () =>
      owner.run(
        "parent",
        () => writeToMailbox(TEAM_LEAD_NAME, { text, from: "worker", timestamp: new Date().toISOString() }, teamName),
        deadline,
      ),
    );
  const unread = async () => (await readMailbox(TEAM_LEAD_NAME, teamName)).filter((m) => !m.read).map((m) => m.text);
  runInScopeOf(session, () =>
    setActiveTeam({
      teamName,
      leadAgentId: `${TEAM_LEAD_NAME}@${teamName}`,
      teamFilePath: getTeamFilePath(teamName),
      createdAt: Date.now(),
    }),
  );
  try {
    const hold = session.send("/help");
    session.pause();
    let now = 0;
    const deadline = new TurnDeadline(1000, () => now);
    await sendMail("before-expiry", deadline);
    now = 1000;
    await sendMail("late-response", deadline);
    session.resume();
    await hold;
    assert.equal((await session.send("")).turnId, null);
    assert.equal(fixture.requests.length, n);

    const active = new TurnDeadline(60000, () => now);
    now += 50000;
    await sendMail("still-active", active);
    await until(() => fixture.requests.length === n + 1);
    await session.waitForIdle();
    const timed = JSON.stringify(fixture.requests[n]?.messages);
    assert.match(timed, /still-active/);
    assert.match(timed, /remain in this turn/);
    assert.doesNotMatch(timed, /before-expiry|late-response|wakeId/);
    await sendMail("ordinary-mail");
    await until(() => fixture.requests.length === n + 2);
    await session.waitForIdle();
    assert.match(JSON.stringify(fixture.requests[n + 1]?.messages), /ordinary-mail/);
    runInScopeOf(session, () => enqueuePendingNotification({ mode: "task-notification", text: "ordinary-job" }));
    await until(() => fixture.requests.length === n + 3);
    await session.waitForIdle();
    const automatic = JSON.stringify(fixture.requests[n + 2]?.messages);
    assert.match(automatic, /ordinary-job/);
    assert.doesNotMatch(automatic, /before-expiry|late-response/);
    assert.deepEqual(await unread(), ["before-expiry", "late-response"]);
    await session.send("Review the reports.");
    assert.match(JSON.stringify(fixture.requests[n + 3]?.messages), /before-expiry.*late-response/);
    assert.deepEqual(await unread(), []);
  } finally {
    runInScopeOf(session, () => clearActiveTeam());
    await session.close();
  }
});

test("automatic wake-up inherits its parent's remaining time", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { SessionControl } = await import("../core/sessionControl.js");
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([{ kind: "tool", ...record("expired-wake"), delayMs: 250 }]);
  let now = 0;
  const deadline = new TurnDeadline(5000, () => now);
  const owner = new SessionControl(() => {});
  runInScopeOf(session, () =>
    owner.run("parent", () => enqueuePendingNotification({ mode: "task-notification", text: "finished" }), deadline),
  );
  await until(() => fixture.requests.length === n + 1);
  now = 5000;
  await session.waitForIdle();
  assert.equal(session.getProgress().state, "cancelled");
  assert.equal(started.includes("expired-wake"), false);
  assert.equal(fixture.requests.length, n + 1);
  await session.close();
});

test("invalid deadlines reject before creating a turn or running a control", async () => {
  const session = await open();
  for (const timeoutMs of [0, -1, NaN, Infinity, 1.2, 2147483648]) {
    await assert.rejects(session.send("status?", { timeoutMs }), { code: "invalid_argument" });
  }
  await session.close();
});

test("an expired paused command leaves a separate insertion free to run", async () => {
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([{ kind: "text", text: "Done" }]);
  const command = session.send("/help", { timeoutMs: 350 });
  session.pause();
  const insertion = session.insert("Next input.");
  assert.equal((await command).reason, "aborted");
  const next = await insertion;
  assert.equal(next.outcome, "queued");
  assert.equal(next.result?.reason, "completed");
  assert.equal(fixture.requests.length, n + 1);
  await session.close();
});

test("only the queued submission expires, without interrupting the current or next turn", async () => {
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([
    { kind: "tool", ...phase("queue-owner") },
    { kind: "text", text: "Opened" },
    { kind: "text", text: "Next" },
  ]);
  const current = session.send("Hold one read.");
  await until(() => pending.has("queue-owner"));
  const { addPastedImage, consumePastedImage } = await import("../core/pastedImages.js");
  const image = { data: "aW1hZ2U=", mimeType: "image/png" as const };
  const marker = addPastedImage({
    block: { type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } },
    filename: "marker",
    mediaType: image.mimeType,
    bytes: 5,
  });
  consumePastedImage(marker);
  const queued = session.send("Drop this input.", { queue: true, timeoutMs: 25, images: [image] });
  assert.equal(consumePastedImage(marker + 1), undefined);
  const expired = await queued;
  assert.equal(expired.turnId, null);
  assert.equal(expired.handled, false);
  assert.equal(expired.reason, "aborted");
  assert.equal(expired.timedOut, true);
  assert.match(expired.stopMessage!, /Time limit/);
  assert.equal(fixture.requests.length, n + 1);
  const next = session.send("Read again.", { queue: true });
  pending.get("queue-owner")!();
  assert.equal((await current).reason, "completed");
  assert.equal((await next).reason, "completed");
  assert.equal(fixture.requests.length, n + 3);
  await session.close();
});

test("expiry dismisses paused approval and cannot authorize a stale write", async () => {
  const session = await runtime.createSession({ persist: false });
  fixture.script([
    { kind: "tool", ...record("expired-approval") },
    { kind: "text", text: "Next" },
  ]);
  const completed: string[] = [];
  session.subscribe((event) => {
    if (event.type === "turn_completed" && event.stopMessage) completed.push(event.stopMessage);
  });
  const turn = session.send("Request a write.", { timeoutMs: 1000 });
  await until(() => session.getProgress().waiting.includes("permission"));
  const request = session.getState().pendingRequests[0]!;
  session.pause();
  const next = session.send("Next turn.", { queue: true });
  const result = await turn;
  assert.equal(result.reason, "aborted");
  assert.equal(result.timedOut, true);
  assert.match(result.stopMessage!, /Time limit/);
  assert.deepEqual(completed, [result.stopMessage]);
  assert.equal(session.respond(request.id, { decision: "allow_once" }), "stale");
  assert.equal(started.includes("expired-approval"), false);
  assert.equal((await next).reason, "completed");
  await session.close();
});

test("a delayed tool response cannot trigger a write after the deadline", async () => {
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([
    { kind: "tool", ...record("expired-tool"), delayMs: 900 },
    { kind: "text", text: "Ready" },
  ]);
  const result = await session.send("Wait for a delayed write.", { timeoutMs: 400 });
  assert.equal(fixture.requests.length, n + 1);
  assert.equal(result.reason, "aborted");
  assert.equal(result.timedOut, true);
  assert.match(result.stopMessage!, /Time limit/);
  assert.equal((await session.send("Ready yet?")).reason, "completed");
  assert.equal(started.includes("expired-tool"), false);
  await session.close();
});

test("the remaining time reminder only appears on the eligible model request", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { SessionControl } = await import("../core/sessionControl.js");
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([
    { kind: "text", text: "Report" },
    { kind: "text", text: "Thanks" },
  ]);
  let now = 0;
  const deadline = new TurnDeadline(60000, () => now);
  now = 50000;
  const owner = new SessionControl(() => {});
  runInScopeOf(session, () =>
    owner.run("parent", () => enqueuePendingNotification({ mode: "task-notification", text: "finished" }), deadline),
  );
  await until(() => fixture.requests.length === n + 1);
  await session.waitForIdle();
  assert.match(JSON.stringify(fixture.requests[n]?.messages), /remain in this turn/);
  await session.send("Review the result.");
  assert.doesNotMatch(JSON.stringify(fixture.requests[n + 1]?.messages), /remain in this turn/);
  await session.close();
});

test("foreground work has a fixed cutoff even when a command is retried", async () => {
  const { TurnDeadline } = await import("../core/turnDeadline.js");
  const { SessionControl } = await import("../core/sessionControl.js");
  const { foregroundTimeouts } = await import("../tools/shellExecution.js");
  const { shellToolLimits } = await import("../tools/shellToolConfig.js");
  const owner = new SessionControl(() => {});
  let now = 0;
  const deadline = new TurnDeadline(600_000, () => now);
  const command = { timeoutMs: 300_000, idleTimeoutMs: 200_000 };
  const limits = shellToolLimits("Bash");
  const plan = (reserve = limits.finishReserveMs) =>
    owner.run("test", () => foregroundTimeouts(command, { ...limits, finishReserveMs: reserve }), deadline);
  assert.deepEqual(foregroundTimeouts(command, limits), { ...command, deadlineLimited: false });
  assert.deepEqual(plan(), { ...command, deadlineLimited: false });
  now = 454_642;
  assert.equal(deadline.remainingMs, 145_358);
  assert.deepEqual(plan(), { timeoutMs: 130_358, idleTimeoutMs: 130_358, deadlineLimited: true });
  assert.deepEqual(plan(0), { timeoutMs: 145_358, idleTimeoutMs: 145_358, deadlineLimited: true });
  assert.deepEqual(plan(2000), { timeoutMs: 143_358, idleTimeoutMs: 143_358, deadlineLimited: true });
  const idle = { timeoutMs: 300_000, idleTimeoutMs: 500 };
  assert.deepEqual(
    owner.run("test", () => foregroundTimeouts(idle, limits), deadline),
    {
      timeoutMs: 130_358,
      idleTimeoutMs: 500,
      deadlineLimited: true,
    },
  );
  now = 585_000;
  const skipped = plan();
  assert.ok(
    "content" in skipped &&
      skipped.isError &&
      typeof skipped.content === "string" &&
      /not started/.test(skipped.content),
  );
  assert.equal(deadline.expired, false);
  now += 15_000;
  assert.equal(deadline.expired, true);
  assert.equal(new TurnDeadline(1_000, () => 0).remainingForWorkMs(15_000), 850);
});

test("a timed foreground command returns its partial result to the model before the turn ends", {
  skip: process.platform === "win32",
}, async () => {
  const session = await open();
  const n = fixture.requests.length;
  fixture.script([
    { kind: "tool", name: "Bash", input: { command: "printf 'receipt-27\\n'; sleep 30", timeout: 60_000 } },
    { kind: "text", text: "Received 27. Verification did not finish." },
  ]);
  try {
    const result = await session.send("Run the operation once and report its status.", { timeoutMs: 6500 });
    assert.equal(result.reason, "completed");
    assert.equal(result.timedOut, undefined);
    assert.equal(fixture.requests.length, n + 2);
    const messages = JSON.stringify(fixture.requests[n + 1]?.messages);
    assert.match(messages, /Timed out after/);
    assert.match(messages, /turn deadline/);
    assert.match(messages, /STDOUT:.*receipt-27/);
  } finally {
    await session.close();
  }
});
