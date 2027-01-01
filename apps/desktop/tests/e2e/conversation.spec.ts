import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send, sessionRow } from "../helpers/agent";
import { measure } from "../helpers/interactionMetrics";
import { longConversation, seedTranscript, type SeedMessage } from "../helpers/transcript";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});
const scroller = (page: Page) => page.locator("[data-conversation-scroller]");
const bottom = (page: Page) => scroller(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
const latest = (page: Page) => page.getByRole("button", { name: "回到最新" });
const sessionId = "89898989-2323-4234-8765-898989898989";
const seed = (messages: SeedMessage[]) => seedTranscript(world, { sessionId, model: "fixture-model", messages });
const call = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: string, is_error = false) => ({ type: "tool_result", tool_use_id: id, content, is_error });
const lines = (count: number) => Array.from({ length: count }, (_, i) => `Line ${i + 1}`).join("\n");

test("reopening a compacted session scrolls through earlier turns without replaying them to the model", async () => {
  const first = "只在原始历史中的问题";
  const kept = "保留下来的最后一问";
  const seeded = seed([{ role: "user", content: first }, { role: "assistant", content: "早期的回答。" }, ...longConversation(10)]);
  const timestamp = new Date().toISOString();
  const compact = (tail: boolean, ...messages: SeedMessage[]) => {
    const snapshot: SeedMessage[] = [
      {
        role: "user",
        content: `This session is being continued from a previous conversation. Saved summary.${tail ? "\n\nRecent messages are preserved verbatim." : ""}`,
      },
      { role: "assistant", content: "[CompactBoundary] type=auto messages=42 compacted_tool_ids=hidden" },
      ...messages,
    ];
    const records = [
      { type: "compaction", trigger: "auto", timestamp },
      ...snapshot.map((message) => ({ type: "message", timestamp, role: message.role, message })),
    ];
    appendFileSync(seeded.transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  };
  compact(false, { role: "user", content: "中间问题" }, { role: "assistant", content: "中间回答。" }, { role: "user", content: kept });
  compact(
    true,
    { role: "user", content: kept },
    { role: "assistant", content: [call("check", "Bash", { command: "check browser" }), call("read", "Read", { file_path: "preview.svg" })] },
    { role: "user", content: [result("check", "Browser unavailable", true), result("read", "found")] },
    { role: "assistant", content: [call("list", "Glob", { pattern: "*.svg" }), call("render", "Bash", { command: "render preview" })] },
    { role: "user", content: [result("list", "preview.svg"), result("render", "Missing dependency", true)] },
    { role: "assistant", content: "暂时无法渲染。" },
  );
  const { page, app } = await seeded.launch();
  try {
    const area = scroller(page);
    const group = area.locator('[data-tool-group="activity"]');
    await expect(group).toBeInViewport({ timeout: 20_000 });
    await expect(area.getByText(kept, { exact: true })).toHaveCount(1);
    await expect(area.getByText("中间回答。")).toBeVisible();
    await expect(area).not.toContainText("CompactBoundary");
    await expect(group).toContainText("2 次失败");
    await expect(group).toContainText("Missing dependency");
    await expect(group).not.toContainText("Browser unavailable");
    const toggle = group.getByRole("button", { name: /已执行 2 条命令/ });
    await toggle.click();
    await expect(group.locator("[data-call]")).toHaveCount(4);
    await expect(group.locator('[data-command="check"]')).toContainText("Browser unavailable");
    await toggle.click();
    await expect(group.locator("[data-call]")).toHaveCount(0);
    await area.hover();
    await page.mouse.wheel(0, -12000);
    await expect(area.getByText(first, { exact: true })).toBeInViewport();
    await latest(page).click();
    await expect(area.getByText("暂时无法渲染。")).toBeInViewport();
    world.fixture.script([{ kind: "text", text: "收到后续消息。" }]);
    await send(page, "继续检查");
    await expect(area.getByText("收到后续消息。")).toBeVisible({ timeout: 20_000 });
    const sent = JSON.stringify(world.fixture.requests.at(-1)?.messages);
    expect(sent).not.toContain(first);
    expect(sent).not.toContain("中间问题");
    expect(sent.split(kept)).toHaveLength(2);
  } finally {
    await app.close();
  }
});

test("a restored tool turn explains unavailable reasoning once and keeps visible summaries expandable", async () => {
  const hidden = { type: "redacted_thinking", data: "opaque-data" };
  const { app, page } = await seed([
    { role: "user", content: "检查图片" },
    { role: "assistant", content: [hidden, call("preview", "Read", { file_path: "image.png" })] },
    { role: "user", content: [result("preview", "ok")] },
    { role: "assistant", content: [hidden, { type: "text", text: "读取完成。" }] },
    { role: "user", content: "核对尺寸" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "核对宽高。", signature: "fixture" },
        { type: "text", text: "尺寸正确。" },
      ],
    },
  ]).launch();
  try {
    await expect(page.getByText("模型未提供可展示的思考摘要")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("opaque-data")).toHaveCount(0);
    await page.getByRole("button", { name: "思考过程", exact: true }).click();
    await expect(page.getByText("核对宽高。")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a collapsed 200-line command lets three real wheel events reach the conversation; explicit details have an exit", async () => {
  const seeded = seed([
    ...longConversation(8),
    { role: "user", content: "检查所有条目" },
    { role: "assistant", content: [call("list", "Bash", { command: "print-200-lines" })] },
    { role: "user", content: [result("list", lines(200))] },
    { role: "assistant", content: "核对完成。\n\n第一项就绪。\n\n第二项就绪。\n\n最后一项。" },
  ]);
  const { page, app } = await seeded.launch();
  try {
    const cmd = page.locator('[data-command="list"]');
    await expect(cmd).toBeInViewport();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await cmd.hover();
    await page.mouse.wheel(0, -150);
    await expect.poll(() => bottom(page)).toBeGreaterThan(130);
    expect(await bottom(page)).toBeLessThan(180);
    const before = await scroller(page).evaluate((el) => el.scrollTop);
    await expect(cmd.locator("[data-tool-output]")).toHaveCount(0);
    await cmd.hover();
    for (let n = 0; n < 3; n++) await page.mouse.wheel(0, 350);
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    expect(await scroller(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(before + 130);
    await expect(page.getByText("最后一项。")).toBeInViewport();
    await expect(latest(page)).toHaveCount(0);
    const toggle = cmd.getByRole("button", { name: /print-200-lines/ });
    const top = await toggle.evaluate((el) => el.getBoundingClientRect().top);
    await toggle.click();
    const details = cmd.locator("[data-tool-output]");
    await expect(details).toBeInViewport();
    await expect(details).toContainText("Line 200");
    await expect.poll(() => bottom(page)).toBeGreaterThan(150);
    expect(Math.abs((await toggle.evaluate((el) => el.getBoundingClientRect().top)) - top)).toBeLessThan(4);
    await details.hover({ position: { x: 30, y: 35 } });
    await page.mouse.wheel(0, 350);
    await expect.poll(() => details.evaluate((el) => el.scrollTop)).toBeGreaterThan(250);
    await details.press("Escape");
    await expect(toggle).toBeFocused();
    await expect(details).toHaveCount(0);
    await expect.poll(() => bottom(page)).toBeLessThan(4);
    // Collapsing the output reached the bottom without a downward scroll event.
    // Another downward wheel gesture here explicitly resumes following.
    await scroller(page).hover();
    await page.mouse.wheel(0, 280);
    world.fixture.script([{ kind: "text", text: `${"新内容。\n\n".repeat(20)}最后一行。` }]);
    await send(page, "接着输出");
    await expect(page.getByText("最后一行。")).toBeAttached();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await expect(page.getByText("最后一行。")).toBeInViewport();
    await expect(latest(page)).toHaveCount(0);
  } finally {
    await app.close();
  }
});

// One open SSE response gives the test deterministic control over each append.
async function streamFixture(opening = `起始行。\n\n${"逐行生成。\n\n".repeat(35)}第一段末尾。\n\n`) {
  let out: ServerResponse | undefined;
  let started = 0,
    elapsed: number | null = null;
  const emit = (type: string, fields: Record<string, unknown> = {}) => out!.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const append = (text: string) => emit("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  const server = createServer((req, res) => {
    if (req.url !== "/v1/messages") {
      res.writeHead(404);
      res.end();
      return;
    }
    req.resume();
    started = performance.now();
    elapsed = null;
    res.once("finish", () => {
      elapsed = Math.round(performance.now() - started);
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    out = res;
    emit("message_start", {
      message: {
        id: "msg_scroll",
        type: "message",
        role: "assistant",
        model: "fixture-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 30, output_tokens: 0 },
      },
    });
    emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    append(opening);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No fixture port");
  writeFileSync(
    join(world.home, ".easy-agent", "settings.json"),
    JSON.stringify({
      autoTitle: false,
      model: "fixture-model",
      models: { "fixture-model": { model: "fixture-model", protocol: "anthropic", baseURL: `http://127.0.0.1:${address.port}`, apiKey: "fixture-token" } },
    }),
  );
  return {
    append,
    streamMs: () => elapsed,
    finish: () => {
      emit("content_block_stop", { index: 0 });
      emit("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 800 } });
      emit("message_stop");
      out!.end();
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("a paced stream records visible update intervals independently of the input cadence", async () => {
  const segments = ["清单", ...Array.from({ length: 20 }, (_, i) => `，第${i + 1}项已核对`)];
  const answer = segments.join("");
  const stream = await streamFixture(segments[0]);
  const { app, page } = await openProject(world);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const clock = await measure(page, stream, answer);
    await send(page, "逐项核对。");
    await page.waitForFunction(() => window.interactionMetrics!.marks.some((m) => m.phase === "update"));
    for (const segment of segments.slice(1)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      stream.append(segment);
    }
    stream.finish();
    await expect(page.locator("[data-conversation] .prose-agent")).toHaveText(answer);
    const row = await clock.finish("stream-paced");
    expect(row.turn).toBe("completed");
    expect(row.updates).toBeGreaterThan(1);
    expect(row.deliveryMs).not.toBeNull();
    expect(row.gapP95Ms).toBeGreaterThanOrEqual(row.gapP50Ms!);
  } finally {
    await app.close();
    stream.close();
  }
});

test("the visible stream clock captures a controlled gap, a verified answer and an interrupted follow-up", async () => {
  test.setTimeout(45_000);
  const opening = "已核对首项。";
  const stream = await streamFixture(opening);
  const { app, page } = await openProject(world);
  try {
    const ending = "清单齐全，核对完成。";
    const clock = await measure(page, stream, opening + ending);
    await send(page, "核对这个清单。");
    const live = page.locator('[data-message-row="live-text"] .stream-caret');
    await expect(live).toHaveText(opening);
    await page.waitForFunction(() => window.interactionMetrics!.marks.some((m) => m.phase === "update"));
    // Deliberate service stall, long enough to cross all three reporting thresholds.
    await new Promise((resolve) => setTimeout(resolve, 5200));
    stream.append(ending);
    await expect(live).toHaveText(opening + ending);
    await page.waitForFunction(() => window.interactionMetrics!.marks.some((m) => m.phase === "delivery"));
    stream.finish();
    await expect(live).toHaveCount(0);
    const completed = await clock.finish("stream-stall");
    expect(completed).toMatchObject({ turn: "completed", main: 1 });
    expect(completed.firstVisibleMs).not.toBeNull();
    expect(completed.deliveryMs!).toBeGreaterThan(completed.firstVisibleMs!);
    expect(completed.frameP95Ms).toBeGreaterThan(0);
    expect(completed.serviceMs).toBeGreaterThan(5000);
    expect(completed.pauses5s).toBeGreaterThan(0);
    expect(completed.longestSilenceMs).toBeGreaterThan(5000);
    const next = await measure(page, stream, "这句不会到达。");
    await send(page, "再核对一次。");
    await expect(live).toHaveText(opening);
    await page.waitForFunction(() => window.interactionMetrics!.marks.some((m) => m.phase === "update"));
    await page.getByRole("button", { name: "中断", exact: true }).click();
    await expect(page.getByText("已中断", { exact: true })).toBeVisible();
    const interrupted = await next.finish("stream-interrupted");
    expect(interrupted.deliveryMs).toBeNull();
    expect(interrupted.turn).not.toBe("completed");
  } finally {
    await app.close();
    stream.close();
  }
});

test("a text burst advances in frames, respects reduced motion and settles immediately with complete Markdown", async () => {
  const stream = await streamFixture("起始。\n\n[参考][doc]");
  const { app, page } = await openProject(world);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await send(page, "分段渲染");
    const live = page.locator('[data-message-row="live-text"] .stream-caret');
    await expect(live).toContainText("[参考][doc]");
    const watch = await live.evaluateHandle((node) => {
      const values = new Set<string>();
      let last = node.textContent;
      const observer = new MutationObserver(() => {
        if (last !== node.textContent) values.add(node.textContent);
        last = node.textContent;
      });
      observer.observe(node, { characterData: true, childList: true, subtree: true });
      return { values, observer };
    });
    const count = () =>
      watch.evaluate(({ values }) => {
        const size = values.size;
        values.clear();
        return size;
      });
    stream.append(`\n\n${"平滑输出👨‍👩‍👧‍👦".repeat(8)}第一段结束。`);
    await expect(live).toContainText("第一段结束。");
    const frames = await count();
    expect(frames).toBeGreaterThan(1);

    await page.emulateMedia({ reducedMotion: "reduce" });
    stream.append(`\n\n${"第二段持续追加。".repeat(55)}\n\n## 标题\n\n正文开始。`);
    await expect(live).toContainText("正文开始。");
    const reducedMotionFrames = await count();
    expect(reducedMotionFrames).toBe(1);
    await watch.evaluate(({ observer }) => observer.disconnect());

    stream.append("\n\n~~~text\n一\n\n二\n~~~\n\n正文结束。\n\n");
    await expect(live.locator("pre code")).toHaveText("一\n\n二");
    await expect(live.getByRole("heading")).toHaveText("标题");
    stream.append("[doc]: https://example.org/\n\n");
    await expect(live.getByRole("link", { name: "参考" })).toHaveAttribute("href", "https://example.org/");

    await page.emulateMedia({ reducedMotion: "no-preference" });
    const ending = `${"收尾".repeat(42)}最终完成。`;
    stream.append(ending);
    stream.finish();
    await expect(live).toHaveCount(0);
    const settled = page.locator("[data-conversation] .prose-agent");
    await expect(settled).toHaveCount(1);
    await expect(settled).toContainText(ending);
    await expect(settled.getByRole("heading")).toHaveText("标题");
    console.log("STREAM", JSON.stringify({ frames, reducedMotionFrames }));
  } finally {
    await app.close();
    stream.close();
  }
});

test("switching sessions then interrupting a streamed reply keeps all received text in the original conversation", async () => {
  const stream = await streamFixture("开始。");
  const { app, page } = await openProject(world);
  try {
    await send(page, "保留已收到的内容");
    const live = page.locator('[data-message-row="live-text"] .stream-caret');
    await expect(live).toHaveText("开始。");
    await page
      .getByRole("button", { name: /^新建会话/ })
      .first()
      .click();
    await expect(live).toHaveCount(0);
    const background = "后台收到的消息。".repeat(18);
    stream.append(background);
    await expect(page.getByText(background)).toHaveCount(0);
    await sessionRow(page, "保留已收到的内容").click();
    await expect(live).toHaveText(`开始。${background}`);
    const final = "中断前的文字。".repeat(32);
    stream.append(final);
    await expect(live).toContainText("中断前");
    await page.getByRole("button", { name: "中断", exact: true }).click();
    await expect(page.getByText("已中断", { exact: true })).toBeVisible({ timeout: 20000 });
    await expect(live).toHaveCount(0);
    await expect(page.locator("[data-conversation] .prose-agent")).toHaveText(`开始。${background}${final}`);
  } finally {
    await app.close();
    stream.close();
  }
});

test("streaming preserves a 140px reading offset and a moving return target, with real wheel interruption and reduced motion", async () => {
  test.setTimeout(45000);
  const stream = await streamFixture();
  const { app, page } = await openProject(world);
  try {
    await send(page, "分段输出");
    await expect(page.getByText("第一段末尾。")).toBeInViewport();
    await expect(page.getByText("正在处理", { exact: true })).toHaveCount(0);
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await scroller(page).hover();
    await page.mouse.wheel(0, -140);
    await expect.poll(() => bottom(page)).toBeGreaterThan(125);
    expect(await bottom(page)).toBeLessThan(165);
    const saved = await scroller(page).evaluate((el) => el.scrollTop);
    stream.append(`${"新增内容。\n\n".repeat(95)}第二段末尾。\n\n`);
    await expect.poll(() => bottom(page)).toBeGreaterThan(2700);
    await expect(latest(page)).toBeVisible();
    expect(Math.abs((await scroller(page).evaluate((el) => el.scrollTop)) - saved)).toBeLessThan(4);
    await latest(page).click();
    await expect(page.getByText("第二段末尾。")).toBeInViewport();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await scroller(page).hover();
    await page.mouse.wheel(0, -430);
    await expect.poll(() => bottom(page)).toBeGreaterThan(400);
    await latest(page).click();
    stream.append(`${"继续跟随。\n\n".repeat(12)}第三段末尾。\n\n`);
    await expect(page.getByText("第三段末尾。")).toBeInViewport();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await scroller(page).hover();
    await page.mouse.wheel(0, -560);
    await expect.poll(() => bottom(page)).toBeGreaterThan(510);
    await latest(page).click();
    await page.mouse.move(680, 310);
    await page.mouse.wheel(0, -260);
    await expect(latest(page)).toBeVisible();
    await page.setViewportSize({ width: 990, height: 720 });
    stream.append("窗口调整后仍不自动跟随。\n\n".repeat(20));
    await expect.poll(() => bottom(page)).toBeGreaterThan(800);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await latest(page).click();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    stream.append("最终完成。");
    stream.finish();
    await expect(page.getByText("最终完成。")).toBeInViewport();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await expect(latest(page)).toHaveCount(0);
  } finally {
    await app.close();
    stream.close();
  }
});

test("approval requires a visible focused card. An empty composer, IME, dialogs and another session never approve", async () => {
  test.setTimeout(45000);
  const path = join(world.project, "approved.md");
  world.fixture.script([
    { kind: "text", text: `${"早先的内容。\n\n".repeat(80)}先前已完成。` },
    { kind: "tool", name: "Write", input: { file_path: path, content: "confirmed\n" } },
    { kind: "text", text: "已确认写入。" },
  ]);
  const { page, app } = await openProject(world);
  try {
    await send(page, "先准备一段背景");
    await expect(page.getByText("先前已完成。")).toBeInViewport();
    await send(page, "现在写文件");
    const request = page.locator("[data-request-card]");
    await expect(request).toBeInViewport({ timeout: 15000 });
    const input = page.getByRole("textbox", { name: "消息" });
    await input.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("1");
    await expect(input).toHaveValue("1");
    await input.fill("");
    await request.focus();
    await request.dispatchEvent("keydown", { key: "1", isComposing: true, bubbles: true, cancelable: true });
    await page.keyboard.press("ControlOrMeta+k");
    const dialog = page.getByRole("dialog", { name: "命令面板" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("1");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await request.focus();
    await scroller(page).hover();
    await page.mouse.wheel(0, -1350);
    const locate = page.getByRole("button", { name: "前往审批" });
    await expect(locate).toBeInViewport();
    await expect(request).not.toBeInViewport();
    await page.keyboard.press("1");
    await page.keyboard.press("Enter");
    await expect(request).toBeAttached();
    expect(existsSync(path)).toBe(false);
    await locate.click();
    await expect(request).toBeInViewport();
    await expect(locate).toHaveCount(0);
    await request.focus();
    await page
      .getByRole("button", { name: /^新建会话/ })
      .first()
      .click();
    await expect(request).toHaveCount(0);
    await input.focus();
    await page.keyboard.press("1");
    await input.fill("");
    await sessionRow(page, "先准备一段背景").click();
    await expect(request).toBeInViewport();
    await expect(request).not.toBeFocused();
    expect(existsSync(path)).toBe(false);
    await request.focus();
    await page.keyboard.press("1");
    await expect(page.getByText("已确认写入。")).toBeInViewport({ timeout: 15000 });
    expect(existsSync(path)).toBe(true);
  } finally {
    await app.close();
  }
});

test("a restored task summarizes commands, a recovery and parallel reads, keeping failures and the final answer in view", async ({
  baseURL: _baseURL,
}, info) => {
  test.setTimeout(45000);
  const calls = Array.from({ length: 32 }, (_, i) => call(`cmd-${i}`, "Bash", { command: `check target-${i}` }));
  const reads = Array.from({ length: 4 }, (_, i) => call(`read-${i}`, "Read", { file_path: `src/item-${i}.ts` }));
  const seeded = seed([
    { role: "user", content: "检查本次提交" },
    { role: "assistant", content: [call("retry", "Bash", { command: "check target-0" }), ...calls] },
    { role: "user", content: [result("retry", "Temporary connection error", true), ...calls.map(({ id }) => result(id, `Output from ${id}`))] },
    { role: "assistant", content: reads },
    { role: "user", content: reads.map(({ id }) => result(id, `File contents of ${id}`)) },
    {
      role: "assistant",
      content: [call("edit", "Write", { file_path: "src/changed.ts", content: lines(80) }), call("error", "Bash", { command: "verify deployment" })],
    },
    { role: "user", content: [result("edit", "Created file: src/changed.ts"), result("error", "Deployment unavailable", true)] },
    { role: "assistant", content: "代码已核对，部署仍需处理。" },
  ]);
  for (const theme of ["dark", "light"] as const) {
    const { app, page } = await seeded.launch({ theme });
    try {
      await page.setViewportSize({ width: 940, height: 760 });
      const commands = page.locator('[data-tool-group="commands"]');
      const files = page.locator('[data-tool-group="explore"]');
      await expect(commands).toContainText("已执行 32 条命令");
      await expect(commands).toContainText("1 次失败后重试成功");
      await expect(files).toContainText("4 个文件");
      await expect(page.getByText("Deployment unavailable", { exact: true })).toBeInViewport();
      await expect(page.getByText("代码已核对，部署仍需处理。")).toBeInViewport();
      await expect(page.locator('[data-message-row="m0"]')).toBeInViewport();
      expect(await scroller(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      await expect(page.locator("[data-tool-output]")).toHaveCount(0);
      expect(await page.locator("[data-message-row]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-message-row")))).toEqual([
        "m0",
        "retry",
        "read-0",
        "edit",
        "error",
        "m7.0",
      ]);
      if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath(`summary-${theme}.png`) });
      await commands.getByRole("button").click();
      await expect(commands.locator("[data-call]")).toHaveCount(33);
      const chosen = commands.locator('[data-call="cmd-27"]');
      await chosen.getByRole("button", { name: /check target-27/ }).click();
      await expect(chosen.getByText("Output from cmd-27")).toBeVisible();
      await commands.getByRole("button", { name: /已执行 32/ }).click();
      await files.getByRole("button").click();
      await files.getByRole("button", { name: /item-3/ }).click();
      await expect(files.getByText("File contents of read-3")).toBeVisible();
      const edit = page.locator('[data-message-row="edit"]');
      await edit.getByRole("button", { name: /changed.ts/ }).click();
      await edit.getByRole("button", { name: /展开剩余/ }).click();
      await expect(edit.getByText("Line 80", { exact: true })).toBeVisible();
    } finally {
      await app.close();
    }
  }
});

test("a timeline decision opens a collapsed group at its exact child", async () => {
  test.setTimeout(45000);
  const paths = ["README.md", "second.md", "third.md"];
  for (const path of paths.slice(1)) writeFileSync(join(world.project, path), `fixture contents of ${path}`);
  world.fixture.script([
    { kind: "tools", calls: paths.map((path) => ({ name: "Read", input: { file_path: join(world.project, path) } })) },
    { kind: "text", text: "记录已读。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "并行读取三个文件");
    await expect(page.getByText("记录已读。")).toBeVisible({ timeout: 20000 });
    const group = page.locator('[data-tool-group="explore"]');
    await expect(group).toContainText("3 个文件");
    await expect(group.locator("[data-call]")).toHaveCount(0);
    await page.getByRole("button", { name: "详情面板", exact: true }).click();
    await page.getByRole("tab", { name: "时间线", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "详情面板" });
    const decisions = panel.getByRole("tree", { name: "记录" }).locator('[data-entry^="decision:"]').filter({ hasText: "Read" });
    await expect(decisions).toHaveCount(3);
    await decisions.nth(1).click();
    await expect(panel.getByText("toolu_2", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "在对话中查看" }).click();
    const child = group.locator('[data-call="toolu_2"]');
    await expect(child).toBeInViewport();
    await expect(child).toBeFocused();
    await child.getByRole("button", { name: /second.md/ }).click();
    await expect(child).toContainText("fixture contents of second.md");
  } finally {
    await app.close();
  }
});

test("pressing End at the live tail keeps following the next lines", async () => {
  const stream = await streamFixture();
  const { app, page } = await openProject(world);
  try {
    await send(page, "分段输出");
    await expect(page.getByText("第一段末尾。")).toBeInViewport();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await scroller(page).press("End");
    await expect(scroller(page)).toBeFocused();
    stream.append(`${"继续跟随。\n\n".repeat(18)}第二段末尾。\n\n`);
    await expect(page.getByText("第二段末尾。")).toBeAttached();
    await expect.poll(() => bottom(page)).toBeLessThan(3);
    await expect(latest(page)).toHaveCount(0);
    await expect(page.getByText("第二段末尾。")).toBeInViewport();
    stream.finish();
  } finally {
    await app.close();
    stream.close();
  }
});
