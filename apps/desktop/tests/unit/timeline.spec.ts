import { expect, test } from "@playwright/test";
import type { DecisionRecord, TraceEntry, TracePage, TraceRequestSummary } from "../../src/shared/agent";
import {
  bodyText,
  decisionTarget,
  EMPTY_NOTES,
  mergeNotes,
  noteLines,
  providerInputTokens,
  queryOf,
  requestBytes,
  outcomeLabel,
  requestOutcome,
  requestTarget,
  timelineRows,
  timelineTurns,
} from "../../src/renderer/features/timeline/model";

function request(id: string, extra: Partial<TraceRequestSummary> = {}): TraceRequestSummary {
  return {
    requestId: id,
    purpose: "main",
    startedAt: "2026-01-01T00:00:00.000Z",
    protocol: "anthropic",
    model: { sent: "fixture-model" },
    params: {} as TraceRequestSummary["params"],
    estimated: true,
    system: { bytes: 10, tokens: 3, hash: "a" },
    tools: { bytes: 20, tokens: 5, hash: "b", count: 1 },
    messages: { bytes: 30, tokens: 7, hash: "c", count: 1, bySource: {} },
    ...extra,
  };
}

const requestEntry = (r: TraceRequestSummary): TraceEntry => ({ kind: "request", cursor: `c-${r.requestId}`, request: r, contentStatus: "none" });
const decision = (id: string, parentRequestId?: string): TraceEntry => ({
  kind: "decision",
  cursor: `c-${id}`,
  decision: {
    decisionId: id,
    kind: "permission",
    source: "permissions",
    time: "2026-01-01T00:00:01.000Z",
    outcome: "allow",
    ...(parentRequestId ? { parentRequestId } : {}),
    detail: { tool: "Read", mode: "default", checked: "allow" },
  } as DecisionRecord,
});

test("filters become trace queries", () => {
  expect(queryOf({ kind: "all" })).toEqual({ limit: 100 });
  expect(queryOf({ kind: "request", purpose: "subagent" })).toEqual({ limit: 100, kinds: ["request", "token_count"], purposes: ["subagent"] });
  expect(queryOf({ kind: "decision", decisionKind: "hook" })).toEqual({ limit: 100, kinds: ["decision"], decisionKinds: ["hook"] });
});

test("records nest under the request they belong to and token counts fold into their request", () => {
  const entries: TraceEntry[] = [
    requestEntry(request("r1")),
    decision("d1", "r1"),
    requestEntry(request("r2", { purpose: "subagent", parentRequestId: "r1", agent: { id: "a1", type: "general-purpose" } })),
    decision("d2", "r2"),
    { kind: "token_count", cursor: "c-t1", requestId: "r1", tokenCount: { status: "counted", system: 1, tools: 2, messages: 3, total: 6 } },
    { kind: "token_count", cursor: "c-t9", requestId: "r9", tokenCount: { status: "failed" } },
    decision("d3", "unknown"),
  ];
  const { rows, counts } = timelineRows(entries);
  expect(rows.map((r) => [r.id, r.depth])).toEqual([
    ["request:r1", 0],
    ["decision:d1", 1],
    ["request:r2", 1],
    ["decision:d2", 2],
    ["token_count:r9", 0],
    ["decision:d3", 0],
  ]);
  expect(counts.get("r1")).toEqual({ status: "counted", system: 1, tools: 2, messages: 3, total: 6 });
});

test("request sizes and provider tokens are counted the way the context panel counts them", () => {
  expect(requestBytes(request("r", { wireBytes: 900, bodyBytes: 800 }))).toBe(900);
  expect(requestBytes(request("r", { bodyBytes: 800 }))).toBe(800);
  expect(requestBytes(request("r"))).toBe(60);
  expect(providerInputTokens(request("r"))).toBeUndefined();
  const done = request("r", {
    result: {
      stopReason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
      durationMs: 5,
      attempts: 1,
      retries: [],
    },
  });
  expect(providerInputTokens(done)).toBe(16);
});

test("page notes add up and say why records are missing", () => {
  const page = (extra: Partial<TracePage>): TracePage => ({
    sessionId: "s",
    source: "file",
    entries: [],
    cursor: "x",
    hasMore: false,
    skippedLines: 0,
    incompleteTail: false,
    dropped: 0,
    ...extra,
  });
  const notes = mergeNotes(mergeNotes(EMPTY_NOTES, page({ skippedLines: 2, dropped: 1 })), page({ skippedLines: 1, incompleteTail: true }));
  expect(notes).toMatchObject({ skippedLines: 3, dropped: 1, incompleteTail: true, missing: false });
  expect(noteLines(notes, false).map((n) => n.text)).toEqual([
    "写入时丢失了 1 条记录（等待写入的记录过多）。",
    "跳过了 3 行无法解析的记录。",
    "文件末尾有一条记录还在写入，写完后会显示。",
  ]);
  expect(noteLines(mergeNotes(EMPTY_NOTES, page({ missing: true, level: "off" })), true)[0].text).toContain("trace.level 是 off");
  expect(noteLines(mergeNotes(EMPTY_NOTES, page({ missing: true })), true)[0].text).toContain("cleanupPeriodDays");
  expect(noteLines(mergeNotes(EMPTY_NOTES, page({ missing: true, level: "summary" })), true)[0].text).toContain("还没有记录文件");
  expect(noteLines(EMPTY_NOTES, true)[0].text).toContain("还没有记录");
  expect(noteLines(mergeNotes(EMPTY_NOTES, page({ source: "memory", missed: 4 })), false).map((n) => n.text)).toEqual([
    "这个会话不保存记录文件，这里只有内存中最近的记录。",
    "4 条记录在读取前已被挤出内存。",
  ]);
});

test("decisions and requests jump to the setting that controls them", () => {
  const of = (entry: TraceEntry) => (entry.kind === "decision" ? entry.decision : (undefined as never));
  expect(decisionTarget(of(decision("d")))).toEqual({ tab: "features", row: "permissions.mode" });
  const route = { ...of(decision("d")), kind: "model_route", detail: { role: "classifier", candidates: [], chosen: "roles" } } as DecisionRecord;
  expect(decisionTarget(route)).toEqual({ tab: "features", row: "model.roles.classifier" });
  const sub = { ...of(decision("d")), kind: "subagent", detail: { name: "reviewer" } } as DecisionRecord;
  expect(decisionTarget(sub)).toEqual({ tab: "agents", row: "agents:reviewer" });
  expect(requestTarget(request("r"))).toBeUndefined();
  expect(requestTarget(request("r", { purpose: "subagent", agent: { id: "x", type: "explorer" } }))).toEqual({ tab: "agents", row: "agents:explorer" });
  expect(requestTarget(request("r", { purpose: "webFetch" }))).toEqual({ tab: "tools", row: "tools:WebFetch" });
});

test("long bodies are cut for display", () => {
  expect(bodyText({ a: 1 })).toEqual({ text: '{\n  "a": 1\n}', cut: false });
  const long = bodyText({ text: "x".repeat(50) }, 20);
  expect(long.cut).toBe(true);
  expect(long.text).toHaveLength(20);
});

test("records group by the turn they belong to, in order, with request counts and time spent", () => {
  const inTurn = (id: string, turnId: string, startedAt: string, durationMs?: number) =>
    requestEntry(
      request(id, {
        turnId,
        startedAt,
        ...(durationMs !== undefined
          ? { result: { stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, durationMs, attempts: 1, retries: [] } }
          : {}),
      } as Partial<TraceRequestSummary>),
    );
  const entries: TraceEntry[] = [
    inTurn("r1", "t1", "2026-01-01T00:00:00.000Z", 1000),
    decision("d1", "r1"),
    { kind: "token_count", cursor: "c-t2", requestId: "r2", tokenCount: { status: "failed" } },
    inTurn("r2", "t1", "2026-01-01T00:00:02.000Z", 3000),
    inTurn("r3", "t2", "2026-01-01T00:01:00.000Z", 500),
  ];
  const turns = timelineTurns(timelineRows(entries).rows);
  expect(turns.map((turn) => [turn.id, turn.requests, turn.rows.map((r) => r.id), turn.durationMs])).toEqual([
    ["t1", 2, ["request:r1", "decision:d1", "request:r2"], 5000],
    ["t2", 1, ["request:r3"], 500],
  ]);
});

test("outcomes read as words, unknown values as sent", () => {
  expect(outcomeLabel("allow")).toBe("允许");
  expect(outcomeLabel("non_blocking_error")).toBe("出错，未阻止");
  expect(outcomeLabel("something_new")).toBe("something_new");
  const done = request("r", {
    result: { stopReason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: 1, attempts: 1, retries: [] },
  } as Partial<TraceRequestSummary>);
  expect(requestOutcome(done)).toEqual({ tone: "ok", text: "要调用工具" });
});
