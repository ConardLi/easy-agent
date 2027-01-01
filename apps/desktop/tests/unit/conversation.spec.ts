import { expect, test } from "@playwright/test";
import type { Block, ToolName, ToolStatus } from "../../src/renderer/agent/viewModel";
import { toolCall } from "../../src/renderer/agent/tools";
import { toItems } from "../../src/renderer/features/session/conversationItems";
import { followPosition } from "../../src/renderer/features/session/useConversationScroll";

test("streaming follows a moving target in small steps and quickly reaches the exact bottom", () => {
  for (const frame of [8, 16, 33]) {
    let top = 200;
    let bottom = top + 28;
    expect(followPosition(top, top, bottom, 0, true)).toBe(top);
    for (let elapsed = 0; elapsed < 180; elapsed += frame) {
      if (elapsed === frame) bottom += 28;
      const next = Math.round(followPosition(top, top, bottom, frame, true)!);
      expect(next).toBeGreaterThanOrEqual(top);
      expect(next).toBeLessThanOrEqual(bottom);
      if (elapsed === 0) expect(next).toBeLessThan(bottom);
      top = next;
    }
    expect(top).toBe(bottom);
  }
});

test("upward input interrupts following even during a resize, while a shorter document stays pinned", () => {
  expect(followPosition(199, 200, 241, 16, true)).toBeNull();
  expect(followPosition(172, 200, 1090, 16, false)).toBeNull();
  expect(followPosition(172, 200, 172, 16, true)).toBe(172);
  expect(followPosition(200, 200, 228, 0, false)).toBe(228);
  expect(followPosition(200, 200, 900, 0, true)).toBe(900);
});

function call(id: string, name: ToolName, target: string, status: ToolStatus = "success"): Block {
  return { kind: "tool", id, tool: { id, name, target, status, startedAt: 1 } };
}
test("completed work stays in order and groups only within a purpose and a user turn", () => {
  const items = toItems([
    { kind: "user", id: "prompt", text: "test the change" },
    call("a", "Bash", "run-tests", "error"),
    call("b", "Bash", "run-tests"),
    call("c", "Bash", "check"),
    call("d", "Read", "src/a"),
    call("e", "Grep", "find"),
    call("f", "Glob", "src/*"),
    call("g", "Read", "x", "running"),
    call("h", "Bash", "compile", "error"),
    call("i", "Bash", "list"),
    call("j", "Bash", "check"),
    { kind: "user", id: "prompt", text: "another turn" },
    call("k", "Bash", "compile"),
    call("l", "Bash", "run-tests", "denied"),
    call("m", "Bash", "run-tests"),
  ]);
  expect(items.map((i) => (i.kind === "group" ? i.tools.map((tool) => tool.id) : i.key))).toEqual([
    "prompt",
    ["a", "b", "c"],
    ["d", "e", "f"],
    "g",
    "h",
    ["i", "j"],
    "prompt#1",
    "k",
    "l",
    "m",
  ]);
});
test("an interrupted or unresolved operation stays visible between successes", () => {
  const calls = [
    call("a", "Read", "a"),
    call("b", "Read", "b", "error"),
    call("c", "Read", "c"),
    call("d", "Read", "d", "interrupted"),
    call("e", "Write", "d"),
  ];
  expect(toItems(calls)).toEqual(calls.map((block) => ({ key: block.id, kind: "block", block })));
});

test("a search with the same pattern in another folder cannot establish recovery", () => {
  const search = (id: string, path: string, isError: boolean): Block => ({
    kind: "tool",
    id,
    tool: toolCall({ id, name: "Grep", input: { pattern: "foo", path }, running: false, result: { text: "output", isError } }),
  });
  const fail = search("first", "src", true);
  expect(toItems([fail, search("other", "test", false)])).toHaveLength(2);
  expect(toItems([fail, search("retry", "src", false)])).toMatchObject([{ kind: "group", tools: [{ id: "first" }, { id: "retry" }] }]);
});

test("dense activity keeps each attempt, error and unavailable summary in transcript order", () => {
  const failed = toolCall({
    id: "browser",
    name: "Bash",
    input: { command: "run browser" },
    running: false,
    result: { text: "Exit code: 133\nSTDERR:\nMissing temporary directory", isError: true },
  });
  const blocks: Block[] = [
    { kind: "tool", id: failed.id, tool: failed },
    call("probe", "Bash", "which browser"),
    call("read", "Read", "image.svg"),
    { kind: "thinking", id: "hidden", text: "", redacted: true },
    call("convert", "Bash", "convert", "error"),
    call("search", "Grep", "id="),
    call("find", "Glob", "*.svg"),
    call("preview", "Bash", "verify"),
  ];
  const items = toItems(blocks);
  expect(items).toHaveLength(1);
  const row = items[0]!;
  expect(row).toMatchObject({ key: "browser", commands: 4, reads: 1, searches: 2, failures: 2, latestFailure: { id: "convert" } });
  if (row.kind !== "activity") throw new Error("Expected compact activity");
  expect(row.entries.map((entry) => entry.id)).toEqual(blocks.map((block) => block.id));
  expect(row.entries[0]).toMatchObject({ status: "error", target: "run browser", summary: "退出码 133", output: "Missing temporary directory" });
  expect(row.entries[3]).toEqual(blocks[3]);
  expect(row.entries[4]).toMatchObject({ status: "error", target: "convert" });
});

test("a busy, denied, approval, write, message or compaction row always breaks activity", () => {
  const request = {
    id: "request",
    kind: "permission" as const,
    turnId: "turn",
    toolUseId: "write",
    toolName: "Write",
    input: { file_path: "item.svg" },
    summary: "Write(item.svg)",
    risk: "Write file",
    ruleHint: "Write",
  };
  const boundaries: Block[] = [
    call("running", "Read", "file", "running"),
    call("denied", "Bash", "command", "denied"),
    call("interrupted", "Bash", "command", "interrupted"),
    { kind: "request", id: request.id, request },
    { kind: "request", id: request.id, request, resolution: "response" },
    call("write", "Write", "file"),
    call("edit", "Edit", "file"),
    { kind: "notice", id: "compact", tone: "info", icon: "compact", text: "Compacted" },
    { kind: "thinking", id: "summary", text: "Verifying output." },
    { kind: "assistant", id: "update", text: "Progress." },
    { kind: "user", id: "prompt", text: "Continue." },
  ];
  const run = (prefix: string) => Array.from({ length: 4 }, (_, i) => call(prefix + i, "Bash", "check", "error"));
  for (const boundary of boundaries) {
    expect(toItems([...run("before"), boundary, ...run("after")])).toMatchObject([
      { key: "before0", kind: "activity" },
      { key: boundary.id, kind: "block", block: boundary },
      { key: "after0", kind: "activity" },
    ]);
  }
});

test("repeated reads and commands retain the first key as the activity grows", () => {
  const calls = Array.from({ length: 1000 }, (_, i) => call(String(i), i % 2 ? "Read" : "Bash", "same target"));
  expect(toItems(calls.slice(0, 3))).toHaveLength(3);
  for (const size of [4, calls.length]) {
    const items = toItems(calls.slice(0, size));
    expect(items).toMatchObject([{ key: "0", kind: "activity", commands: size / 2, reads: size / 2, failures: 0 }]);
    const row = items[0]!;
    if (row.kind === "activity") expect(row.entries).toHaveLength(size);
  }
});
