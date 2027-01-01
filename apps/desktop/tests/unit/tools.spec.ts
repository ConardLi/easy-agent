import { expect, test } from "@playwright/test";
import { failureSummary, replacementDiff, toolCall } from "../../src/renderer/agent/tools";

test("shell cards show the output sections and a failing exit code", () => {
  const result = "Command: ls\nRead-only: true\nSandbox: disabled\nExit code: 2\n\nSTDOUT:\na\nb\n\nSTDERR:\nboom\n";
  const card = toolCall({ id: "1", name: "Bash", input: { command: "ls" }, result: { text: result, isError: true }, running: false });
  expect(card).toMatchObject({ name: "Bash", target: "ls", status: "error", summary: "退出码 2", output: "a\nb\n\nboom" });
});

test("failure summaries prefer stderr and actionable exceptions without rewriting output", () => {
  for (const [before, cause] of [
    ["node:internal/modules/run_main:123\n  triggerUncaughtException(\n  ^", "browserType.launch: ENOENT: no such directory"],
    ["[WARNING:net] Failed to read DnsConfig.", "[FATAL:bootstrap] Check failed: permission denied"],
    ['Traceback (most recent call last):\n  File "test.py", line 1', "RuntimeError: invalid image"],
    ["Traceback (most recent call last):\n  raise RuntimeError(msg)", "RuntimeError: verify must follow open"],
    ["", "Error: input format unsupported"],
    ["progress\n".repeat(4000), "Error: final check failed"],
  ] as const) {
    const text = `Exit code: 1\n\nSTDOUT:\n/tmp/result.svg\n\nSTDERR:\n${before}\n${cause}\n   at test.js:1`;
    const card = toolCall({ id: "t", name: "Bash", result: { text, isError: true }, running: false });
    expect(failureSummary(card)).toBe(cause);
    expect(card.rawOutput).toBe(text);
  }
  expect(failureSummary({ name: "Read", output: "Missing file\nMore details" })).toBe("Missing file");
  expect(
    failureSummary({ name: "Bash", output: "Sandbox events (3): checks\nFull sandbox log: /tmp/log\n<sandbox_violations>See summary.</sandbox_violations>" }),
  ).toBeUndefined();
  expect(failureSummary({ name: "Bash" })).toBeUndefined();
});

test("task actions show the subject or ID and retain the original tool name", () => {
  expect(toolCall({ id: "c", name: "TaskCreate", input: { subject: "核对预览" }, running: true })).toMatchObject({
    action: "创建任务",
    target: "核对预览",
    label: "TaskCreate",
  });
  expect(toolCall({ id: "u", name: "TaskUpdate", input: { taskId: "2", status: "completed" }, running: true })).toMatchObject({
    action: "完成任务",
    target: "#2",
    label: "TaskUpdate",
  });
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
