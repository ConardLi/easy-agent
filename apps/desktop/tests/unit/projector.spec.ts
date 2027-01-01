import { expect, test } from "@playwright/test";
import { changesOf } from "../../src/renderer/agent/projector/derive";
import { promptOf } from "../../src/renderer/agent/projector/messages";
import { applyEvent, blocksOf, endedByExit, type SessionView, viewFromState, withHistory } from "../../src/renderer/agent/projector/session";
import type { SessionEvent, SessionState } from "../../src/shared/agent";
import { setLocale, shown } from "../../src/shared/i18n";

const SESSION = "s1";

function state(patch: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: SESSION,
    cwd: "/work/demo",
    busy: false,
    turnId: null,
    model: "fixture-model",
    modelSource: "default",
    permissionMode: "default",
    taskMode: "todo",
    thinking: { type: "adaptive" },
    effort: null,
    messages: [],
    usage: { total: { input_tokens: 0, output_tokens: 0 }, turn: null, lastCall: null, context: null },
    pendingRequests: [],
    todos: [],
    tasks: [],
    backgroundAgents: [],
    ...patch,
  } as SessionState;
}

/** Apply event bodies in order, numbering them like the SDK does. */
function run(view: SessionView, bodies: Record<string, unknown>[]): SessionView {
  let seq = view.seq;
  return bodies.reduce((v, body) => applyEvent(v, { sessionId: SESSION, seq: ++seq, ...body } as SessionEvent, 1000 + seq * 10), view);
}

const start = () => viewFromState("w1", state(), 0);
const user = (text: string) => ({ role: "user", content: text });

test("a full compaction keeps earlier prompts and shows the retained tail only once, even if the snapshot grew", () => {
  const messages = [
    user("This session is being continued from a previous conversation.\n\nRecent messages are preserved verbatim."),
    { role: "assistant", content: "[CompactBoundary] type=auto messages=2" },
    user("keep"),
  ];
  const view = run(start(), [
    { type: "messages_changed", messages: [user("before"), user("keep")] },
    { type: "messages_changed", messages },
    { type: "compacted", trigger: "auto" },
    { type: "messages_changed", messages: [...messages, { role: "assistant", content: "after" }] },
  ]);
  const prompts = blocksOf(view).filter((block) => block.kind === "user");
  expect(prompts.map((prompt) => prompt.text)).toEqual(["before", "keep"]);
  expect(prompts[0]).not.toHaveProperty("messageIndex");
  expect(prompts[1]?.messageIndex).toBe(2);
  expect(view.archived).toHaveLength(1);
});

test("a snapshot and a history reply in either order cannot replace or duplicate active messages", () => {
  const current = state({ messages: [{ role: "user", content: "current" }] });
  const history = {
    segments: [[{ role: "user" as const, content: "earlier" }], [{ role: "user" as const, content: "middle" }]],
    revertedToolUses: ["old-edit"],
  };
  const restored = withHistory(viewFromState("w1", current, -1), history);
  const view = withHistory(viewFromState("w1", current, 4, restored), history);
  expect(view.messages).toBe(current.messages);
  expect(view.reverted).toEqual(["old-edit"]);
  const blocks = blocksOf(view);
  expect(new Set(blocks.map((block) => block.id)).size).toBe(3);
  expect(blocks.map((block) => block.kind === "user" && block.text)).toEqual(["earlier", "middle", "current"]);
  expect(blocks.slice(0, 2).every((block) => !("messageIndex" in block))).toBe(true);
  expect(blocks.at(-1)).toHaveProperty("messageIndex", 0);
});

test("redacted reasoning never enters the view and compacted turns have a single localized boundary", () => {
  const hidden = { role: "assistant", content: [{ type: "redacted_thinking", data: "opaque-secret" }] };
  const previous = [user("first"), hidden, hidden, hidden];
  const messages = [
    user("This session is being continued from a previous conversation"),
    { role: "assistant", content: "[CompactBoundary] type=auto messages=4 compacted_tool_ids=private-id" },
    hidden,
  ];
  const live = run(start(), [
    { type: "messages_changed", messages: previous },
    { type: "messages_changed", messages },
    { type: "compacted", trigger: "auto" },
  ]);
  const blocks = blocksOf(live);
  expect(blocks.filter((b) => b.kind === "thinking")).toMatchObject([{ redacted: true, text: "" }]);
  expect(blocks.filter((b) => b.kind === "notice")).toMatchObject([{ icon: "compact", text: "上下文已自动压缩" }]);
  expect(JSON.stringify(blocks)).not.toMatch(/opaque-secret|private-id|CompactBoundary/);
  const restored = blocksOf(run(start(), [{ type: "messages_changed", messages }]));
  expect(restored.filter((b) => b.kind === "notice")).toMatchObject([{ icon: "compact" }]);
  const mixed = blocksOf(
    run(start(), [
      {
        type: "messages_changed",
        messages: [
          user("second"),
          hidden,
          { role: "assistant", content: [{ type: "thinking", thinking: "visible" }] },
          { role: "assistant", content: "[CompactBoundary] is a marker" },
        ],
      },
    ]),
  );
  expect(mixed.filter((b) => b.kind === "thinking")).toMatchObject([{ text: "visible" }]);
  expect(mixed.at(-1)).toMatchObject({ kind: "assistant", text: "[CompactBoundary] is a marker" });
});

test("display metadata survives partial input, completion and restored snapshots", () => {
  const render = { kind: "diff", summaryKey: "destination" } as const;
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "edit", source: "user", runsModel: true },
    { type: "tool_started", toolUseId: "custom1", name: "Save_file", render },
    { type: "tool_input_delta", toolUseId: "custom1", partialJson: '{"destination":"a.ts","old_string":"old","new_string":"ne' },
  ]);
  expect(blocksOf(view).find((b) => b.id === "custom1")).toMatchObject({
    kind: "tool",
    tool: { name: "Edit", label: "Save_file", target: "a.ts", added: 1, removed: 1 },
  });
  const input = { destination: "a.ts", old_string: "old", new_string: "new" };
  view = run(view, [{ type: "tool_completed", toolUseId: "custom1", name: "Save_file", render, input, result: { content: "saved" } }]);
  expect(blocksOf(view).find((b) => b.id === "custom1")).toMatchObject({ tool: { status: "success", name: "Edit" } });
  const restored = viewFromState(
    "w1",
    state({
      toolDisplay: { Save_file: render },
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "custom1", name: "Save_file", input }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "custom1", content: "saved" }] },
      ],
    }),
    0,
  );
  expect(blocksOf(restored).find((b) => b.id === "custom1")).toMatchObject({
    tool: { name: "Edit", label: "Save_file", target: "a.ts", status: "success", added: 1, removed: 1 },
  });
});

test("a streamed reply shows live and is replaced by the committed message", () => {
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "hi", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("hi")] },
    { type: "text_delta", text: "Hel" },
    { type: "text_delta", text: "lo" },
  ]);
  expect(blocksOf(view).map((b) => [b.kind, "text" in b ? b.text : ""])).toEqual([
    ["user", "hi"],
    ["assistant", "Hello"],
  ]);
  expect(blocksOf(view)[1]).toMatchObject({ streaming: true });

  view = run(view, [
    { type: "messages_changed", messages: [user("hi"), { role: "assistant", content: [{ type: "text", text: "Hello" }] }] },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "completed" },
  ]);
  const blocks = blocksOf(view);
  expect(blocks).toHaveLength(2);
  expect(blocks[1]).toMatchObject({ kind: "assistant", text: "Hello" });
  expect(blocks[1]).not.toHaveProperty("streaming");
  expect(view.busy).toBe(false);
});

test("a turn running when its process exits ends with what had streamed kept", () => {
  const running = run(start(), [
    { type: "turn_started", turnId: "t1", input: "hi", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("hi")] },
    { type: "text_delta", text: "Half a rep" },
  ]);
  const ended = endedByExit(running);
  expect(ended.busy).toBe(false);
  expect(ended.turn).toBeNull();
  expect(blocksOf(ended).map((b) => [b.kind, "text" in b ? b.text : ""])).toEqual([
    ["user", "hi"],
    ["assistant", "Half a rep"],
    ["notice", "Agent 进程退出了，这一轮停下了"],
  ]);
  // An idle conversation has nothing to end.
  const idle = start();
  expect(endedByExit(idle)).toBe(idle);
});

test("duplicate and stale events are ignored", () => {
  const view = run(start(), [{ type: "text_delta", text: "a" }]);
  const again = applyEvent(view, { sessionId: SESSION, seq: view.seq, type: "text_delta", text: "a" } as SessionEvent);
  expect(again).toBe(view);
});

test("a tool call shows its input, live output, and result", () => {
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "run", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("run")] },
    { type: "tool_started", toolUseId: "tu1", name: "Bash" },
  ]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "tool", tool: { name: "Bash", status: "running" } });

  const assistant = { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } }] };
  view = run(view, [
    { type: "messages_changed", messages: [user("run"), assistant] },
    {
      type: "tool_progress",
      toolUseId: "tu1",
      progress: { kind: "bash", progress: { output: "running…", totalLines: 1, totalBytes: 8, startTime: 0, done: false } },
    },
  ]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "tool", tool: { target: "npm test", status: "running", output: "running…" } });

  view = run(view, [
    { type: "tool_completed", toolUseId: "tu1", name: "Bash", input: { command: "npm test" }, result: { content: "ok" } },
    {
      type: "messages_changed",
      messages: [user("run"), assistant, { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] }],
    },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "completed" },
  ]);
  const tool = blocksOf(view).find((b) => b.kind === "tool");
  expect(tool).toMatchObject({ tool: { status: "success", output: "ok" } });
  expect(tool?.kind === "tool" && tool.tool.durationMs).toBeGreaterThan(0);
});

test("a tool call shows its input while the model is still writing it", () => {
  const input = { file_path: "/work/demo/src/app.ts", content: "one\ntwo\nthree\n" };
  const json = JSON.stringify(input);
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "write", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("write")] },
    { type: "tool_started", toolUseId: "tu1", name: "Write" },
    { type: "tool_input_delta", toolUseId: "tu1", partialJson: json.slice(0, 12) },
  ]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "tool", tool: { name: "Write", target: "", status: "running" } });

  view = run(view, [{ type: "tool_input_delta", toolUseId: "tu1", partialJson: json.slice(12, json.indexOf("two") + 1) }]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "tool", tool: { target: "src/app.ts", added: 2 } });

  view = run(view, [{ type: "tool_input_delta", toolUseId: "tu1", partialJson: json.slice(json.indexOf("two") + 1) }]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "tool", tool: { target: "src/app.ts", added: 3 } });

  // The committed call replaces the streamed one.
  const assistant = { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Write", input }] };
  view = run(view, [{ type: "messages_changed", messages: [user("write"), assistant] }]);
  const tools = blocksOf(view).filter((b) => b.kind === "tool");
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({ tool: { target: "src/app.ts", added: 3 } });
});

test("an edit shows its diff once the new text starts", () => {
  const json = JSON.stringify({ file_path: "a.ts", old_string: "let a = 1;\n", new_string: "const a = 1;\n" });
  const at = json.indexOf("new_string");
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "edit", source: "user", runsModel: true },
    { type: "tool_started", toolUseId: "tu1", name: "Edit" },
    { type: "tool_input_delta", toolUseId: "tu1", partialJson: json.slice(0, at) },
  ]);
  let tool = blocksOf(view).at(-1);
  expect(tool).toMatchObject({ kind: "tool", tool: { target: "a.ts", added: 0, removed: 0 } });

  view = run(view, [{ type: "tool_input_delta", toolUseId: "tu1", partialJson: json.slice(at, at + 20) }]);
  tool = blocksOf(view).at(-1);
  expect(tool).toMatchObject({ kind: "tool", tool: { added: 1, removed: 1 } });
});

test("a restarted request drops what streamed before it", () => {
  const view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "go", source: "user", runsModel: true },
    { type: "text_delta", text: "Partial" },
    { type: "tool_started", toolUseId: "tu1", name: "Bash" },
    { type: "stream_restart", reason: "max_tokens_escalation" },
  ]);
  expect(blocksOf(view).filter((b) => b.kind === "assistant" || b.kind === "tool")).toEqual([]);
});

test("denied and unfinished calls get their own status", () => {
  const messages = [
    user("go"),
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "a", name: "Write", input: { file_path: "/work/demo/x.ts", content: "one\ntwo" } },
        { type: "tool_use", id: "b", name: "Edit", input: { file_path: "/work/demo/y.ts", old_string: "a\nb\nc", new_string: "a\nB\nc" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "Permission denied for Write.", is_error: true }] },
  ];
  const tools = blocksOf(viewFromState("w1", state({ messages: messages as SessionState["messages"] }), 0)).filter((b) => b.kind === "tool");
  expect(tools[0]).toMatchObject({ tool: { name: "Write", status: "denied", target: "x.ts", added: 2, removed: 0 } });
  expect(tools[1]).toMatchObject({ tool: { name: "Edit", status: "interrupted", added: 1, removed: 1 } });
  expect(tools[1]?.kind === "tool" && tools[1].tool.diff?.map((l) => l.type)).toEqual(["ctx", "del", "add", "ctx"]);
});

test("context the Agent adds is hidden and command markers show what was typed", () => {
  const messages = [
    user("[session-start]\nhook output"),
    user("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>src</command-args>"),
    user("[skill_invocation:review]\nRun skill…"),
    user("[user-context]\nsome context\n\nreal question"),
  ];
  const blocks = blocksOf(viewFromState("w1", state({ messages: messages as SessionState["messages"] }), 0));
  expect(blocks.map((b) => (b.kind === "user" ? b.text : b.kind))).toEqual(["/review src", "real question"]);
});

test("notices sit where they happened, and clearing keeps the old conversation visible", () => {
  let view = run(start(), [
    { type: "messages_changed", messages: [user("one"), { role: "assistant", content: "first" }] },
    { type: "mode_changed", mode: "plan", previousMode: "default" },
    { type: "messages_changed", messages: [user("one"), { role: "assistant", content: "first" }, user("two")] },
  ]);
  expect(blocksOf(view).map((b) => b.kind)).toEqual(["user", "assistant", "notice", "user"]);
  expect(view.permissionMode).toBe("plan");

  view = run(view, [{ type: "session_cleared" }, { type: "messages_changed", messages: [] }, { type: "messages_changed", messages: [user("three")] }]);
  const texts = blocksOf(view).map((b) => (b.kind === "notice" ? b.text : b.kind === "user" ? b.text : b.kind));
  expect(texts).toEqual(["one", "assistant", "已切换到计划模式", "two", "上下文已清空", "three"]);
});

test("a conversation rewind drops the later turns instead of keeping them as history", () => {
  const two = [user("one"), { role: "assistant", content: "first" }, user("two"), { role: "assistant", content: "second" }];
  let view = run(start(), [
    { type: "messages_changed", messages: two.slice(0, 2) },
    { type: "mode_changed", mode: "plan", previousMode: "default" },
    { type: "messages_changed", messages: two },
    { type: "error", message: "boom" },
  ]);
  expect(blocksOf(view).find((b) => b.kind === "user" && b.text === "two")).toMatchObject({ messageIndex: 2 });

  const kept = two.slice(0, 2);
  view = run(view, [
    { type: "session_rewound", scope: "both", checkpointId: "t2", messageIndex: 2, messages: kept, files: [] },
    { type: "messages_changed", messages: kept },
  ]);
  const texts = blocksOf(view).map((b) => (b.kind === "notice" ? b.text : b.kind === "user" ? b.text : b.kind));
  expect(texts).toEqual(["one", "assistant", "已切换到计划模式"]);
  expect(view.archived).toEqual([]);
});

test("archived prompts lose their message index, so they cannot be rewound to", () => {
  const view = run(start(), [
    { type: "messages_changed", messages: [user("one"), { role: "assistant", content: "first" }] },
    { type: "session_cleared" },
    { type: "messages_changed", messages: [] },
  ]);
  expect(view.messages).toEqual([]);
  const archived = blocksOf(view).find((b) => b.kind === "user");
  expect(archived).toMatchObject({ text: "one" });
  expect(archived).not.toHaveProperty("messageIndex");
});

test("notices and the archived conversation are worded in the language they are shown in", () => {
  const read = { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/work/demo/a.ts" } }] };
  const view = run(start(), [
    { type: "messages_changed", messages: [user("one"), read, { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "1\ta\n2\tb" }] }] },
    { type: "mode_changed", mode: "plan", previousMode: "default" },
    { type: "session_cleared" },
    { type: "messages_changed", messages: [] },
    { type: "api_retry", message: "429 rate limit", attempt: 1, maxRetries: 3 },
  ]);
  const words = () => blocksOf(view).map((b) => (b.kind === "notice" ? [b.text, b.detail] : b.kind === "tool" ? [b.tool.name, b.tool.summary] : [b.kind]));
  const chinese = [["user"], ["Read", "2 行"], ["已切换到计划模式"], ["上下文已清空"], ["限流重试（第 1/3 次）", "429 rate limit"]];
  expect(words()).toEqual(chinese);
  setLocale("en");
  try {
    expect(words()).toEqual([
      ["user"],
      ["Read", "2 lines"],
      ["Switched to Plan mode"],
      ["Context cleared"],
      ["Retry after rate limiting (1/3)", "429 rate limit"],
    ]);
  } finally {
    setLocale("zh-CN");
  }
  expect(words()).toEqual(chinese);
});

test("a files rewind keeps the conversation, says what it restored, and leaves the undone edits out of the changes", () => {
  const write = (id: string, file: string) => ({
    role: "assistant",
    content: [{ type: "tool_use", id, name: "Write", input: { file_path: `/work/demo/${file}`, content: "x\n" } }],
  });
  const done = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
  const messages = [user("first"), write("w1", "a.ts"), done("w1"), user("second"), write("w2", "b.ts"), done("w2")];
  let view = run(start(), [{ type: "messages_changed", messages }]);
  expect(changesOf(view).map((c) => c.path)).toEqual(["a.ts", "b.ts"]);

  view = run(view, [{ type: "session_rewound", scope: "files", checkpointId: "t2", messageIndex: 3, messages, files: ["b.ts"] }]);
  expect(view.messages).toHaveLength(messages.length);
  expect(changesOf(view).map((c) => c.path)).toEqual(["a.ts"]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "notice", text: "已把 1 个文件恢复到这条消息之前" });

  view = run(view, [{ type: "session_rewound", scope: "files", checkpointId: null, messageIndex: null, messages, files: ["a.ts"] }]);
  expect(changesOf(view)).toEqual([]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "notice", text: "已回退本会话的全部文件改动，恢复了 1 个文件" });

  // A reloaded window starts from the snapshot; the Agent says which edits were undone.
  const reloaded = viewFromState("w1", state({ messages, revertedToolUses: ["w2"] } as Partial<SessionState>), 0);
  expect(changesOf(reloaded).map((c) => c.path)).toEqual(["a.ts"]);
});

test("undoing every file change also leaves out the edits of the conversation before a clear", () => {
  const write = (id: string, file: string) => ({
    role: "assistant",
    content: [{ type: "tool_use", id, name: "Write", input: { file_path: `/work/demo/${file}`, content: "x\n" } }],
  });
  const done = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
  let view = run(start(), [
    { type: "messages_changed", messages: [user("first"), write("w1", "a.ts"), done("w1")] },
    { type: "session_cleared" },
    { type: "messages_changed", messages: [] },
    { type: "messages_changed", messages: [user("second"), write("w2", "b.ts"), done("w2")] },
  ]);
  expect(view.archived).toHaveLength(1);
  expect(changesOf(view).map((c) => c.path)).toEqual(["a.ts", "b.ts"]);

  view = run(view, [{ type: "session_rewound", scope: "files", checkpointId: null, messageIndex: null, messages: view.messages, files: ["a.ts", "b.ts"] }]);
  expect(changesOf(view)).toEqual([]);
  expect(view.reverted.sort()).toEqual(["w1", "w2"]);
});

test("rewinding one file leaves only its edits out of the changes, also from before a clear", () => {
  const write = (id: string, file: string) => ({
    role: "assistant",
    content: [{ type: "tool_use", id, name: "Write", input: { file_path: `/work/demo/${file}`, content: "x\n" } }],
  });
  const done = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });
  let view = run(start(), [
    { type: "messages_changed", messages: [user("first"), write("w1", "a.ts"), done("w1")] },
    { type: "session_cleared" },
    { type: "messages_changed", messages: [] },
    { type: "messages_changed", messages: [user("second"), write("w2", "a.ts"), done("w2"), write("w3", "b.ts"), done("w3")] },
  ]);
  expect(changesOf(view).map((c) => c.path)).toEqual(["a.ts", "b.ts"]);

  view = run(view, [
    {
      type: "session_rewound",
      scope: "files",
      checkpointId: null,
      messageIndex: null,
      messages: view.messages,
      files: ["a.ts"],
      paths: ["a.ts"],
      revertedToolUses: ["w2"],
    },
  ]);
  expect(changesOf(view).map((c) => c.path)).toEqual(["b.ts"]);
  expect(view.reverted.sort()).toEqual(["w1", "w2"]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "notice", text: "已把 a.ts 恢复到这个会话改它之前" });

  view = run(view, [
    { type: "session_rewound", scope: "files", checkpointId: "t2", messageIndex: 0, messages: view.messages, files: [], paths: ["b.ts"], revertedToolUses: [] },
  ]);
  expect(changesOf(view).map((c) => c.path)).toEqual(["b.ts"]);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "notice", text: "b.ts 不用恢复，内容没有变化" });
});

test("a prompt is sent again without the image markers, with its images", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "what is this?\n[Image #1]" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ],
  } as SessionState["messages"][number];
  expect(promptOf(message)).toEqual({ text: "what is this?", images: [{ data: "AAAA", mimeType: "image/png" }] });
  expect(promptOf(undefined)).toEqual({ text: "", images: [] });
});

test("image-only prompts render one thumbnail with no SDK notice or chip, both live and after restore", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } } as const;
  const message = { role: "user", content: [{ type: "text", text: "[Image #7]" }, image] } as SessionState["messages"][number];
  const live = run(start(), [
    { type: "turn_started", turnId: "t1", input: "[Image #7]", source: "user", runsModel: true },
    { type: "notice", tone: "info", title: "Image attached", body: "[Image #7]" },
    { type: "messages_changed", messages: [message] },
  ]);
  for (const view of [live, viewFromState("w1", state({ messages: [message] }), 0)]) {
    expect(blocksOf(view)).toMatchObject([{ kind: "user", text: "", attachments: [{ kind: "image", dataUrl: "data:image/png;base64,AAAA" }] }]);
  }
  const caption = {
    role: "user",
    content: [{ type: "text", text: "Compare [Image #7] here\n[Image #8]\n[Image #9]" }, image, image],
  } as SessionState["messages"][number];
  expect(promptOf(caption).text).toBe("Compare [Image #7] here");
  expect(promptOf({ role: "user", content: "[Image #7]" }).text).toBe("[Image #7]");
  expect(blocksOf(run(start(), [{ type: "notice", tone: "error", title: "Image failed", body: "invalid" }]))).toMatchObject([
    { kind: "notice", detail: "invalid" },
  ]);
});

test("output of the picker commands is replaced by a notice of the change", () => {
  const view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "/model other", source: "user", runsModel: false },
    { type: "command_output", kind: "info", message: "Switched model to other" },
    { type: "model_changed", model: "other", source: "session" },
    { type: "turn_completed", turnId: "t1", handled: true },
    { type: "turn_started", turnId: "t2", input: "/cost", source: "user", runsModel: false },
    { type: "command_output", kind: "info", message: "Total cost: $0" },
    { type: "turn_completed", turnId: "t2", handled: true },
  ]);
  expect(blocksOf(view)).toEqual([
    expect.objectContaining({ kind: "notice", icon: "model", text: "模型已切换为 other" }),
    expect.objectContaining({ kind: "notice", icon: "command", text: "/cost", detail: "Total cost: $0" }),
  ]);
  expect(view.model).toBe("other");
});

test("model notices in active and archived turns follow renames without changing their profile IDs", () => {
  const view = run(start(), [
    { type: "messages_changed", messages: [user("one")] },
    { type: "model_changed", model: "work", source: "session" },
    { type: "session_cleared" },
    { type: "messages_changed", messages: [] },
    { type: "model_changed", model: "work", source: "default" },
  ]);
  const notices = (name: string) => blocksOf(view, new Map([["work", name]])).flatMap((b) => (b.kind === "notice" && b.icon === "model" ? [b.text] : []));
  expect(notices("写作")).toEqual(["模型已切换为 写作", "模型已恢复默认：写作"]);
  expect(notices("ep-123")).toEqual(["模型已切换为 ep-123", "模型已恢复默认：ep-123"]);
  expect(view.model).toBe("work");
});

test("an interrupted reply keeps its partial text and says it was interrupted", () => {
  const view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "go", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("go")] },
    { type: "text_delta", text: "partial" },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "aborted" },
  ]);
  expect(blocksOf(view).map((b) => [b.kind, "text" in b ? b.text : ""])).toEqual([
    ["user", "go"],
    ["assistant", "partial"],
    ["notice", "已中断"],
  ]);
});

test("a state snapshot replaces the view, also from a restarted process", () => {
  const view = run(start(), [{ type: "text_delta", text: "x" }]);
  const restarted = applyEvent(view, {
    sessionId: SESSION,
    seq: 0,
    type: "state_snapshot",
    state: state({ messages: [user("saved")] as SessionState["messages"] }),
  } as SessionEvent);
  expect(restarted.seq).toBe(0);
  expect(blocksOf(restarted).map((b) => b.kind)).toEqual(["user"]);
  const next = applyEvent(restarted, { sessionId: SESSION, seq: 1, type: "text_delta", text: "y" } as SessionEvent);
  expect(next.stream.text).toBe("y");
});

test("requests show as cards where they were raised and keep how they ended", () => {
  const request = {
    id: "r1",
    kind: "permission",
    turnId: "t1",
    toolUseId: "tu1",
    toolName: "Write",
    input: { file_path: "/work/demo/a.ts", content: "x" },
    summary: "Write(a.ts)",
    risk: "Medium risk: writes files in the workspace",
    ruleHint: "Write",
  };
  const assistant = { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Write", input: request.input }] };
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "go", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("go"), assistant] },
    { type: "request_opened", request },
  ]);
  expect(view.pendingRequests).toHaveLength(1);
  expect(blocksOf(view).map((b) => b.kind)).toEqual(["user", "tool", "request"]);

  view = run(view, [{ type: "request_resolved", requestId: "r1", kind: "permission", resolution: "response" }]);
  expect(view.pendingRequests).toHaveLength(0);
  expect(blocksOf(view).at(-1)).toMatchObject({ kind: "request", id: "r1", resolution: "response" });

  // A snapshot with a pending request (e.g. after the window reloads) shows its card once.
  const restored = viewFromState(
    "w1",
    state({ messages: [user("go"), assistant] as SessionState["messages"], pendingRequests: [request] as SessionState["pendingRequests"] }),
    0,
  );
  expect(blocksOf(restored).filter((b) => b.kind === "request")).toHaveLength(1);
});

test("a snapshot closes missing requests, keeps answers and leaves only live cards actionable", () => {
  const view = run(start(), [
    { type: "request_opened", request: { id: "answered", kind: "permission" } },
    { type: "request_resolved", requestId: "answered", kind: "permission", resolution: "response" },
    { type: "request_opened", request: { id: "missing", kind: "permission" } },
    { type: "request_opened", request: { id: "live", kind: "question" } },
  ]);
  const snapshot = state({ pendingRequests: view.pendingRequests.filter((request) => request.id === "live") });
  const restored = run(view, [{ type: "state_snapshot", state: snapshot }]);
  const cards = blocksOf(restored).filter((b) => b.kind === "request");
  expect(cards.map((card) => [card.id, card.resolution])).toEqual([
    ["answered", "response"],
    ["missing", "closed"],
    ["live", undefined],
  ]);
  expect(view.pendingRequests.map((request) => request.id)).toEqual(["missing", "live"]);
});

test("a crash closes pending requests even after compaction and stops showing task controls", () => {
  const active = run(start(), [
    { type: "turn_started", turnId: "t1", input: "run", source: "user", runsModel: true },
    { type: "messages_changed", messages: [user("before"), user("more")] },
    { type: "request_opened", request: { id: "waiting", kind: "permission" } },
    { type: "messages_changed", messages: [user("after")] },
    { type: "progress_changed", progress: { state: "paused", background: 1, turnId: "t1", steps: [], models: 0, completed: 0, waiting: ["permission"] } },
  ]);
  expect(blocksOf(active).filter((b) => b.kind === "request")).toHaveLength(1);
  for (const busy of [true, false]) {
    const ended = endedByExit({ ...active, busy });
    expect(ended.pendingRequests).toEqual([]);
    expect(ended.progress).toBeUndefined();
    expect(blocksOf(ended).filter((b) => b.kind === "request")).toMatchObject([{ id: "waiting", resolution: "closed" }]);
    const restarted = run(ended, [{ type: "state_snapshot", state: state({ messages: ended.messages }) }]);
    expect(blocksOf(restarted).filter((b) => b.kind === "request" && !b.resolution)).toEqual([]);
  }
});

test("thinking, todos, tasks, and background agents follow their events", () => {
  const view = run(start(), [
    { type: "thinking_changed", thinking: { type: "disabled" }, effort: null },
    { type: "todos_changed", todos: [{ content: "Run tests", activeForm: "Running tests", status: "in_progress" }] },
    { type: "task_mode_changed", mode: "todo" },
    {
      type: "background_agents_changed",
      agents: [{ agentId: "a1", agentType: "Explore", prompt: "p", startedAt: "2026-01-01T00:00:00Z", status: "running", toolUseCount: 2 }],
    },
  ]);
  expect(view.effort).toBe("off");
  expect(view.todos[0]?.status).toBe("in_progress");
  expect(view.taskMode).toBe("todo");
  expect(view.backgroundAgents[0]?.agentId).toBe("a1");
  const high = run(view, [{ type: "thinking_changed", thinking: { type: "adaptive" }, effort: "high" }]);
  expect(high.effort).toBe("high");
});

test("a sub-agent call shows its progress and conclusion", () => {
  const progress = { agentType: "Explore", description: "Find the entry", toolUseCount: 0, startTime: 0, status: "running" };
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "go", source: "user", runsModel: true },
    { type: "tool_started", toolUseId: "ag1", name: "Agent", subAgentProgress: progress },
    { type: "tool_progress", toolUseId: "ag1", progress: { kind: "subagent", progress: { ...progress, toolUseCount: 3, lastToolName: "Grep" } } },
  ]);
  expect(blocksOf(view).at(-1)).toMatchObject({
    kind: "tool",
    tool: { name: "Task", status: "running", target: "Find the entry", agent: { type: "Explore", toolUses: 3, lastTool: "Grep" } },
  });
  const assistant = {
    role: "assistant",
    content: [{ type: "tool_use", id: "ag1", name: "Agent", input: { description: "Find the entry", prompt: "p", subagent_type: "Explore" } }],
  };
  view = run(view, [
    {
      type: "messages_changed",
      messages: [user("go"), assistant, { role: "user", content: [{ type: "tool_result", tool_use_id: "ag1", content: "It is src/cli.ts." }] }],
    },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "completed" },
  ]);
  expect(blocksOf(view).find((b) => b.kind === "tool")).toMatchObject({ tool: { status: "success", agent: { result: "It is src/cli.ts." } } });
});

test("retries update one notice and say when the provider throttles", () => {
  let view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "hi", source: "user", runsModel: true },
    { type: "api_retry", attempt: 1, maxRetries: 3, delayMs: 500, message: "API Error: Rate limit reached (429). The request was throttled — retry shortly." },
    { type: "api_retry", attempt: 2, maxRetries: 3, delayMs: 1000, message: "API Error: Rate limit reached (429). The request was throttled — retry shortly." },
  ]);
  let notices = blocksOf(view).filter((b) => b.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(shown(view.retrying!)).toBe("请求被限流，正在重试（第 2/3 次）");
  expect(notices[0]).toMatchObject({ tone: "warning", text: "限流重试（第 2/3 次）" });
  view = run(view, [{ type: "api_retry", attempt: 3, maxRetries: 3, delayMs: 2000, message: "API Error: The server returned an error (5xx)." }]);
  notices = blocksOf(view).filter((b) => b.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(shown(view.retrying!)).toBe("请求失败，正在重试（第 3/3 次）");
  expect(notices[0]).toMatchObject({ text: "请求失败重试（第 3/3 次）" });
  view = run(view, [
    { type: "error", message: "API Error: The server returned an error (5xx)." },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "model_error" },
  ]);
  expect(
    blocksOf(view)
      .filter((b) => b.kind === "notice")
      .at(-1),
  ).toMatchObject({ tone: "danger", text: "模型请求失败" });
});

test("retry status clears on first response, interruption, exit or snapshot without rewriting history", () => {
  const retry = { type: "api_retry", attempt: 1, maxRetries: 2, delayMs: 500, message: "529 overload" };
  const live = run(viewFromState("w1", state({ busy: true }), 0), [retry]);
  expect(shown(live.retrying!)).toBe("服务繁忙，正在重试（第 1/2 次）");
  expect(run(live, [{ type: "progress_changed", progress: { models: 1, steps: [] } }]).retrying).toEqual(live.retrying);
  for (const done of [
    run(live, [{ type: "text_delta", text: "ok" }]),
    run(live, [{ type: "thinking_started" }]),
    run(live, [{ type: "tool_started", toolUseId: "read", name: "Read" }]),
    run(live, [{ type: "error", message: "API Error: 500" }]),
    run(live, [{ type: "turn_completed", reason: "aborted" }]),
    run(live, [{ type: "turn_failed", error: { message: "failed" } }]),
    run(live, [{ type: "progress_changed", progress: { models: 0, steps: [] } }]),
    endedByExit(live),
    viewFromState("w1", state(), 3, live),
  ]) {
    expect(done.retrying).toBeUndefined();
    expect(blocksOf(done)[0]).toMatchObject({ kind: "notice", text: "服务繁忙重试（第 1/2 次）", detail: "529 overload" });
  }
  const later = run(live, [{ type: "text_delta", text: "partial" }, { type: "stream_restart", reason: "stream_retry" }, retry]);
  expect(later.extras).toHaveLength(2);
  expect(live.extras).toHaveLength(1);
  expect(live.retrying).toBeDefined();
});

test("a full context stops the turn with one notice that offers compaction", () => {
  const view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "hi", source: "user", runsModel: true },
    {
      type: "error",
      message: "Context window limit reached (9000 tokens estimated, blocking limit 5400, window 8000). Use /compact to free space.",
    },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "blocking_limit" },
  ]);
  const notices = blocksOf(view).filter((b) => b.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    tone: "danger",
    text: "上下文已满，这一轮停下了。压缩或清空上下文后再继续",
    detail: "估算 9000 tokens，上限 5400（窗口 8000）",
    actions: ["compact", "clear"],
  });
  expect(view.busy).toBe(false);
});

test("a session switched with /resume says so", () => {
  const view = run(start(), [{ type: "session_replaced", messages: [user("old")], totalUsage: { input_tokens: 0, output_tokens: 0 } }]);
  expect(blocksOf(view).map((b) => (b.kind === "notice" ? b.text : b.kind))).toEqual(["user", "已换成另一个会话"]);
});

test("a connection setting the Agent cannot use is told apart from a failed request", () => {
  const view = run(start(), [
    { type: "turn_started", turnId: "t1", input: "hi", source: "user", runsModel: true },
    { type: "error", message: "API Error: models.fixture-model.apiKey: provide this profile's API Key." },
    { type: "turn_completed", turnId: "t1", handled: true, reason: "model_error" },
  ]);
  expect(blocksOf(view).filter((b) => b.kind === "notice")).toEqual([
    expect.objectContaining({ text: "模型连接配置有问题，请求没有发出", detail: "models.fixture-model.apiKey: provide this profile's API Key." }),
  ]);
});
