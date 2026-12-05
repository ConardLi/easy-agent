import { expect, test } from "@playwright/test";
import { replacementDiff, toolCall } from "../../src/renderer/agent/tools";

test("shell cards show the output sections and a failing exit code", () => {
  const result = "Command: ls\nRead-only: true\nSandbox: disabled\nExit code: 2\n\nSTDOUT:\na\nb\n\nSTDERR:\nboom\n";
  const card = toolCall({ id: "1", name: "Bash", input: { command: "ls" }, result: { text: result, isError: true }, running: false });
  expect(card).toMatchObject({ name: "Bash", target: "ls", status: "error", summary: "退出码 2", output: "a\nb\n\nboom" });
});

test("MCP and unknown tools keep their real names", () => {
  expect(toolCall({ id: "1", name: "mcp__github__create_issue", input: { title: "x" }, running: true })).toMatchObject({
    name: "mcp",
    server: "github",
    label: "create_issue",
    status: "running",
  });
  expect(toolCall({ id: "2", name: "Skill", input: { skill: "review" }, running: false })).toMatchObject({
    name: "other",
    label: "Skill",
    target: "review",
    status: "interrupted",
  });
});

test("paths inside the workspace are shown relative to it", () => {
  const card = toolCall({ id: "1", name: "Read", input: { file_path: "/w/src/a.ts" }, running: true, cwd: "/w" });
  expect(card.target).toBe("src/a.ts");
});

test("a replacement diff keeps shared lines as context", () => {
  const diff = replacementDiff("a\nb\nc\nd", "a\nB\nC\nd");
  expect(diff.lines.map((l) => `${l.type}:${l.text}`)).toEqual(["ctx:a", "del:b", "del:c", "add:B", "add:C", "ctx:d"]);
  expect([diff.added, diff.removed]).toEqual([2, 2]);
});

test("Agent calls become sub-agent cards", () => {
  const card = toolCall({ id: "1", name: "Agent", input: { description: "Find it", subagent_type: "Explore" }, running: true });
  expect(card).toMatchObject({ name: "Task", target: "Find it", status: "running", agent: { type: "Explore", steps: [] } });
});

test("renamed tools select terminal and diff views from metadata and mapped summary fields", () => {
  expect(
    toolCall({
      id: "shell",
      name: "Run_project",
      render: { kind: "terminal", summaryKey: "script" },
      input: { script: "npm test" },
      running: true,
      liveOutput: "one test",
    }),
  ).toMatchObject({ name: "Bash", label: "Run_project", target: "npm test", output: "one test", status: "running" });
  expect(
    toolCall({
      id: "edit",
      name: "Save_file",
      render: { kind: "diff", summaryKey: "destination" },
      input: { destination: "/w/a.ts", old_string: "before", new_string: "after" },
      cwd: "/w",
      running: true,
    }),
  ).toMatchObject({ name: "Edit", label: "Save_file", target: "a.ts", added: 1, removed: 1 });
});

test("unknown kinds fall back to readable generic cards even under a built-in name", () => {
  const result = { text: "the actual output", isError: false };
  expect(
    toolCall({
      id: "unknown",
      name: "Bash",
      render: { kind: "future", summaryKey: "detail" } as never,
      input: { detail: "a summary", command: "not a command view" },
      result,
      running: false,
    }),
  ).toMatchObject({ name: "other", label: "Bash", target: "a summary", output: result.text });
});

test("MCP generic metadata preserves server and display label", () => {
  expect(toolCall({ id: "mcp", name: "mcp__github__create_issue", render: { kind: "generic" }, input: {}, running: true })).toMatchObject({
    name: "mcp",
    server: "github",
    label: "create_issue",
  });
});
