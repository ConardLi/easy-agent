import { expect, test } from "@playwright/test";
import type { SessionView } from "../../src/renderer/agent/projector/session";
import { clearDraft, clearSubmitted, draftKey, readDraft, restoreDraft } from "../../src/renderer/state/composerDraft";
import { useSessions } from "../../src/renderer/state/sessions";

type Queue = typeof import("../../src/renderer/state/queue");
let queue: Queue;
const a = draftKey("w", "a");
const b = draftKey("w", "b");
const calls: string[] = [];
const fail: ((error: unknown) => void)[] = [];
const finish: ((result?: unknown) => void)[] = [];
const call = (_workspaceId: string, method: string, { sessionId, input }: { sessionId: string; input?: string }) => {
  calls.push(`${sessionId} ${method} ${input ?? ""}`.trim());
  return new Promise((resolve) => {
    finish.push((result = { turnId: "ended" }) => resolve({ ok: true, result }));
    fail.push((error) => resolve({ ok: false, error }));
  });
};
const session = (id: string, busy: boolean, paused = false): SessionView => ({
  id,
  workspaceId: "w",
  seq: 0,
  cwd: "/test",
  busy,
  model: "fixture",
  permissionMode: "default",
  effort: "default",
  usage: null,
  pendingRequests: [],
  messages: [],
  archived: [],
  extras: [],
  stream: { text: "", thinking: null, tools: [] },
  tools: {},
  thinkingMs: {},
  turn: null,
  todos: [],
  tasks: [],
  taskMode: "todo",
  backgroundAgents: [],
  reverted: [],
  counter: 0,
  progress: { turnId: "turn-one", state: paused ? "paused" : "running", models: 0, background: 0, waiting: [], completed: 0, steps: [] },
});

test.beforeAll(async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { easyAgent: { agent: { call } } } });
  try {
    queue = await import("../../src/renderer/state/queue");
    queue.startQueue();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test.beforeEach(() => {
  calls.length = 0;
  finish.length = 0;
  fail.length = 0;
  clearDraft(a);
  clearDraft(b);
  queue.useQueue.setState({ bySession: {} });
  useSessions.setState({ views: { a: session("a", true), b: session("b", true) }, activeId: "a" });
});

test("synchronous store notifications claim one send at a time in FIFO order", async () => {
  for (const text of ["first", "second", "third"]) queue.useQueue.getState().add("a", { text, images: [] });
  useSessions.setState({ views: { a: session("a", false) } });
  expect(calls).toEqual(["a session/send first"]);
  finish.shift()!();
  await expect.poll(() => calls.slice()).toEqual(["a session/send first", "a session/send second"]);
  finish.shift()!();
  await expect.poll(() => calls.slice()).toEqual(["a session/send first", "a session/send second", "a session/send third"]);
  finish.shift()!();
  expect(queue.useQueue.getState().bySession.a).toEqual([]);
});

test("fast consecutive messages keep their order even if controls reply in reverse", async () => {
  const first = queue.controlBeforeQueue("w", "a", "one", "turn-one");
  const second = queue.controlBeforeQueue("w", "a", "two", "turn-one");
  useSessions.setState({ views: { a: session("a", false) } });
  finish.pop()!({ action: "input" });
  await second;
  expect(calls).toEqual(["a session/control one", "a session/control two"]);
  finish.shift()!({ action: "input" });
  await first;
  expect(calls.at(-1)).toBe("a session/send one");
  finish.shift()!();
  await expect.poll(() => calls.at(-1)).toBe("a session/send two");
  finish.shift()!();
});

test("a late control reply cannot requeue input recovered by cancellation", async () => {
  const first = queue.controlBeforeQueue("w", "a", "later", "turn-one");
  const stop = queue.cancelTask("a");
  finish.pop()!({ state: "cancelled" });
  await stop;
  useSessions.setState({ views: { a: session("a", false) } });
  finish.shift()!({ action: "input" });
  await first;
  expect(calls).toEqual(["a session/control later", "a session/cancel"]);
  expect(readDraft(a).text).toBe("later");
});

test("a delayed typed stop preserves the old session's drafts after switching, including images", async () => {
  const image = { data: "AA==", mimeType: "image/png" as const };
  queue.useQueue.getState().add("a", { text: "later", images: [image] });
  queue.useQueue.getState().add("b", { text: "other", images: [] });
  const pending = queue.controlBeforeQueue("w", "a", "stop", "turn-one");
  useSessions.setState({ activeId: "b", views: { a: session("a", false), b: session("b", true) } });
  expect(calls).toEqual(["a session/control stop"]);
  finish.shift()!({ action: "cancel", progress: { state: "cancelled" } });
  await pending;
  expect(calls).toEqual(["a session/control stop"]);
  expect(queue.useQueue.getState().bySession.a).toEqual([]);
  expect(queue.useQueue.getState().bySession.b?.[0]?.text).toBe("other");
  expect(readDraft(b).text).toBe("");
  useSessions.setState({ activeId: "a" });
  expect(readDraft(a)).toMatchObject({ text: "later", attachments: [{ image }] });
  expect(calls).toHaveLength(1);
});

test("cancelling a paused background session restores drafts without auto-sending on release", async () => {
  useSessions.setState({ views: { a: session("a", false, true), b: session("b", true) }, activeId: "b" });
  queue.useQueue.getState().add("a", { text: "keep", images: [] });
  const pending = queue.cancelTask("a");
  useSessions.setState({ views: { a: session("a", false), b: session("b", true) } });
  finish.shift()!({ state: "cancelled" });
  await pending;
  expect(calls).toEqual(["a session/cancel"]);
  expect(readDraft(a).text).toBe("keep");
});

test("a second response before the next frame cannot overwrite the accepted decision", async () => {
  const { respond } = await import("../../src/renderer/state/actions");
  const pendingRequests = ["first", "other"].map((id) => ({ id, kind: "permission" })) as SessionView["pendingRequests"];
  useSessions.setState({ views: { a: { ...session("a", true), pendingRequests } }, responses: {} });
  const accepted = respond("a", "first", { decision: "allow_once" });
  const duplicate = respond("a", "first", { decision: "deny" });
  const stale = respond("a", "other", { decision: "allow_once" });
  void respond("a", "missing", { decision: "allow_once" });
  expect(calls).toEqual(["a session/respond", "a session/respond"]);
  expect(useSessions.getState().responses).toEqual({});
  finish.shift()!({ outcome: "resolved" });
  finish.shift()!({ outcome: "stale" });
  await Promise.all([accepted, duplicate, stale]);
  // The resolved event has not reached the renderer yet.
  await respond("a", "first", { decision: "deny" });
  expect(calls).toHaveLength(2);
  expect(useSessions.getState().responses).toEqual({ first: { decision: "allow_once" } });
});

test("crashed sessions restore all waiting and inserting messages before clearing busy", async () => {
  const image = { data: "AA==", mimeType: "image/png" as const };
  queue.useQueue.getState().add("a", { text: "one", images: [image] });
  queue.useQueue.getState().add("a", { text: "two", images: [] });
  queue.useQueue.getState().add("b", { text: "other", images: [] });
  const insertion = queue.insertQueued("a", queue.useQueue.getState().bySession.a![0]!.id);
  queue.recoverOnExit(["a", "b"]);
  useSessions.setState({ views: { a: session("a", false), b: session("b", false) } });
  fail.shift()!({ code: 0, message: "Host exited." });
  await insertion;
  expect(calls).toEqual(["a session/insert one"]);
  expect(readDraft(a)).toMatchObject({ text: "one\n\ntwo", attachments: [{ image }] });
  expect(readDraft(b).text).toBe("other");
});

test("a failed send restores its message and the rest of the queue without another automatic attempt", async () => {
  for (const text of ["first", "second"]) queue.useQueue.getState().add("a", { text, images: [] });
  useSessions.setState({ views: { a: session("a", false) } });
  fail.shift()!({ code: 0, message: "Host exited." });
  await expect.poll(() => readDraft(a).text).toBe("first\n\nsecond");
  expect(calls).toEqual(["a session/send first"]);
});

for (const reply of [
  { outcome: "blocked", reason: "Cancelled before delivery." },
  { outcome: "queued", result: { turnId: null, reason: "aborted" } },
])
  test(`a cancelled ${reply.outcome} insertion returns undelivered text and images only to its original composer`, async () => {
    const image = { data: "AA==", mimeType: "image/png" as const };
    queue.useQueue.getState().add("a", { text: "pending", images: [image] });
    const insertion = queue.insertQueued("a", queue.useQueue.getState().bySession.a![0]!.id);
    useSessions.setState({ activeId: "b" });
    finish.shift()!(reply);
    await insertion;
    expect(readDraft(a)).toMatchObject({ text: "pending", attachments: [{ image }] });
    expect(readDraft(b).text).toBe("");
    expect(calls).toEqual(["a session/insert pending"]);
  });

test("a cancelled queued send that never started returns to the draft but a running one stays sent", async () => {
  queue.useQueue.getState().add("a", { text: "waiting", images: [] });
  queue.useQueue.getState().add("b", { text: "started", images: [] });
  useSessions.setState({ views: { a: session("a", false), b: session("b", false) } });
  for (const call of calls) finish.shift()!({ turnId: call.startsWith("a ") ? null : "already-started", reason: "aborted" });
  await expect.poll(() => readDraft(a).text).toBe("waiting");
  expect(readDraft(b).text).toBe("");
  expect(calls).toHaveLength(2);
});

test("late send completion preserves newer text and images, with independent workspace drafts", () => {
  const image = { data: "AA==", mimeType: "image/png" as const };
  restoreDraft(a, [{ text: "", images: [image] }]);
  const sent = readDraft(a);
  restoreDraft(a, [{ text: "later", images: [image] }]);
  clearSubmitted(a, sent);
  expect(readDraft(a)).toMatchObject({ text: "later", attachments: [{ image }] });
  expect(readDraft(a).attachments[0]?.id).not.toBe(sent.attachments[0]?.id);
  expect(readDraft(draftKey("other", "a")).text).toBe("");
});
