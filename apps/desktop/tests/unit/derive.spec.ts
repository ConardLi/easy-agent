import { expect, test } from "@playwright/test";
import { changesOf, changeTurnsOf, exportMarkdown } from "../../src/renderer/agent/projector/derive";
import { type ReviewComment, reviewMessage, sameLine, snippetAt } from "../../src/renderer/agent/review";
import { viewFromState } from "../../src/renderer/agent/projector/session";
import type { SessionState } from "../../src/shared/agent";
import { aliasFor, listSlash, matchSlash, uiActions } from "../../src/renderer/lib/slash";

function view(messages: unknown[]) {
  return viewFromState(
    "w1",
    {
      sessionId: "s1",
      cwd: "/w",
      busy: false,
      turnId: null,
      model: "m",
      modelSource: "default",
      permissionMode: "default",
      taskMode: "todo",
      thinking: { type: "adaptive" },
      effort: null,
      messages,
      usage: { total: { input_tokens: 0, output_tokens: 0 }, turn: null, lastCall: null, context: null },
      pendingRequests: [],
      todos: [],
      tasks: [],
      backgroundAgents: [],
    } as unknown as SessionState,
    0,
  );
}

const call = (id: string, name: string, input: Record<string, unknown>) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input }] });
const result = (id: string, content: string, isError = false) => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
});

test("changes add up per file and skip failed calls", () => {
  const v = view([
    { role: "user", content: "go" },
    call("1", "Write", { file_path: "/w/a.ts", content: "one\ntwo" }),
    result("1", "Created file: a.ts (7 chars)"),
    call("2", "Edit", { file_path: "/w/a.ts", old_string: "two", new_string: "three" }),
    result("2", "Updated file: a.ts"),
    call("3", "Edit", { file_path: "/w/b.ts", old_string: "x", new_string: "y" }),
    result("3", "String not found", true),
  ]);
  const changes = changesOf(v);
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({ path: "a.ts", kind: "added", added: 3, removed: 1 });
});

test("changes can be viewed one turn at a time", () => {
  const v = view([
    { role: "user", content: "first" },
    call("1", "Write", { file_path: "/w/a.ts", content: "one" }),
    result("1", "Created file: a.ts (3 chars)"),
    { role: "user", content: "second\nwith two lines" },
    call("2", "Write", { file_path: "/w/b.ts", content: "two" }),
    result("2", "Created file: b.ts (3 chars)"),
    call("3", "Edit", { file_path: "/w/a.ts", old_string: "one", new_string: "uno" }),
    result("3", "Updated file: a.ts"),
    { role: "user", content: "third, no edits" },
  ]);
  const turns = changeTurnsOf(v);
  expect(turns.map((turn) => [turn.number, turn.prompt, turn.files, turn.messageIndex])).toEqual([
    [1, "first", 1, 0],
    [2, "second\nwith two lines", 2, 3],
  ]);
  expect(changesOf(v, turns[0]!.id).map((c) => [c.path, c.added])).toEqual([["a.ts", 1]]);
  expect(changesOf(v, turns[1]!.id).map((c) => [c.path, c.added, c.removed])).toEqual([
    ["b.ts", 1, 0],
    ["a.ts", 1, 1],
  ]);
  expect(changesOf(v).map((c) => c.path)).toEqual(["a.ts", "b.ts"]);

  // A turn whose edits a files rewind undid drops out.
  const undone = { ...v, reverted: ["1"] };
  expect(changeTurnsOf(undone).map((turn) => turn.number)).toEqual([2]);
});

test("review comments name the file, the line, and the code around it", () => {
  const v = view([
    { role: "user", content: "go" },
    call("1", "Write", { file_path: "/w/src/app.ts", content: "a\nb\nc\nd\ne\nf" }),
    result("1", "Created file: src/app.ts"),
    call("2", "Edit", { file_path: "/w/src/app.ts", old_string: "c", new_string: "C" }),
    result("2", "Updated file: src/app.ts"),
  ]);
  const [change] = changesOf(v);
  const diff = change!.diff;
  // Line 4 of the written file: two lines either side, but not across the edit's hunk.
  const written = snippetAt(diff, 3);
  expect(written.snippet.map((line) => line.text)).toEqual(["b", "c", "d", "e", "f"]);
  expect(written.at).toBe(2);
  const edit = diff.findIndex((line) => line.type === "add" && line.text === "C");
  const edited = snippetAt(diff, edit);
  expect(edited.snippet.map((line) => line.text)).toEqual(["c", "C"]);

  const comments: ReviewComment[] = [
    { id: "x", path: change!.path, ...written, text: "  Use a constant here.  " },
    { id: "y", path: change!.path, ...edited, text: "Why uppercase?" },
  ];
  expect(sameLine(comments[0]!, diff[3]!)).toBe(true);
  expect(sameLine(comments[0]!, diff[2]!)).toBe(false);
  const message = reviewMessage(comments);
  expect(message).toContain("请处理下面 2 条代码评审意见");
  expect(message).toContain("`src/app.ts` 第 4 行\n```\n + 2 | b\n + 3 | c\n>+ 4 | d\n + 5 | e\n + 6 | f\n```\nUse a constant here.");
  // An edit's numbers count from its snippet, so that comment points at the code instead of a line number.
  expect(message).toContain("`src/app.ts` 中的一处修改\n```\n - c\n>+ C\n```\nWhy uppercase?");
});

test("the export has the conversation and leaves thinking out", () => {
  const v = view([
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret" },
        { type: "text", text: "Hi there." },
      ],
    },
  ]);
  const md = exportMarkdown(v, "标题", new Date(0));
  expect(md).toContain("# 标题");
  expect(md).toContain("## 你\n\nhello");
  expect(md).toContain("## Easy Agent\n\nHi there.");
  expect(md).not.toContain("secret");
});

test("slash lists skills, commands, and Agent commands, then the window's actions", () => {
  const entries = listSlash({ skills: [{ name: "review", description: "Review code" }], userCommands: [{ name: "kit:standup", description: "Standup" }] });
  expect(entries.map((e) => `${e.group}:${e.name}`)).toEqual(["skill:review", "command:kit:standup", "agent:compact", "agent:init"]);
  expect(entries[1]?.source).toBe("插件 kit");
  // A bare slash shows everything: what goes to the Agent first, then every action of the window.
  const all = matchSlash(entries, "");
  expect(all.slice(0, entries.length)).toEqual(entries);
  expect(all.slice(entries.length).map((e) => e.action)).toEqual(uiActions().map((a) => a.action));
  // A typed query keeps the actions behind the matching skills and commands.
  const m = matchSlash(entries, "m");
  expect(m[0]).toMatchObject({ group: "agent", name: "compact" });
  expect(m.filter((e) => e.group === "action").map((e) => e.action)).toEqual(["model", "auto", "mcp", "plugins", "rules"]);
  expect(matchSlash(entries, "mo").find((e) => e.group === "action")?.action).toBe("model");
  expect(aliasFor("diff")?.action).toBe("changes");
});
