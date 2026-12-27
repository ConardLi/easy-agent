import { expect, test } from "@playwright/test";
import type { Block, ToolName, ToolStatus } from "../../src/renderer/agent/viewModel";
import { toolCall } from "../../src/renderer/agent/tools";
import { toItems } from "../../src/renderer/features/session/conversationItems";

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
