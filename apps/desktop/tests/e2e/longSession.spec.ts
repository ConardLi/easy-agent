import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, send } from "../helpers/agent";
import { type SeedMessage, seedTranscript } from "../helpers/transcript";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

/** `turns` rounds of a prompt, a reply with a shell command, its result, and a closing reply: four messages each. */
function longConversation(turns: number): SeedMessage[] {
  const messages: SeedMessage[] = [];
  for (let i = 1; i <= turns; i++) {
    const id = `toolu_seed_${i}`;
    messages.push({ role: "user", content: `第 ${i} 个问题：检查模块 ${i}` });
    messages.push({
      role: "assistant",
      content: [
        { type: "text", text: `先看一下模块 ${i} 的文件。` },
        { type: "tool_use", id, name: "Bash", input: { command: `ls src/module-${i}`, description: "列出文件" } },
      ],
    });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `index.ts\nutil.ts\nmodule-${i}.test.ts` }] });
    const reply =
      i % 5 === 0
        ? `模块 ${i} 有一处可以简化：\n\n\`\`\`ts\nexport function load${i}(path: string) {\n  return readFile(path, "utf8");\n}\n\`\`\`\n\n- 去掉重复的读取\n- 补一个测试\n\n改完以后行为不变。`
        : `模块 ${i} 看完了，没有问题。`;
    messages.push({ role: "assistant", content: reply });
  }
  return messages;
}

const scroller = (page: Page) => page.locator("[data-conversation-scroller]");
const distanceToBottom = (page: Page) => scroller(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

interface ScrollStats {
  frames: number;
  meanMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  fps: number;
  /** Share of frames that took at most 20 ms. */
  smooth: number;
  longTasks: number;
  maxRows: number;
}

/** Scroll the conversation by `step` pixels every animation frame, top to bottom and back, timing each frame. */
function measureScrolling(page: Page): Promise<ScrollStats> {
  return scroller(page).evaluate(async (el) => {
    let longTasks = 0;
    const observer = new PerformanceObserver((list) => {
      longTasks += list.getEntries().length;
    });
    observer.observe({ type: "longtask" });
    const intervals: number[] = [];
    let maxRows = 0;
    const step = Math.round(el.clientHeight / 3);
    const pass = (direction: 1 | -1) =>
      new Promise<void>((resolve) => {
        let last = 0;
        let frames = 0;
        const tick = (now: number) => {
          if (last) intervals.push(now - last);
          last = now;
          maxRows = Math.max(maxRows, el.querySelectorAll("[data-message-row]").length);
          const end = direction < 0 ? el.scrollTop <= 0 : el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
          if (end || ++frames > 1500) return resolve();
          el.scrollTop += direction * step;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    await pass(-1);
    await pass(1);
    observer.disconnect();
    const sorted = [...intervals].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
    const mean = intervals.reduce((a, b) => a + b, 0) / Math.max(1, intervals.length);
    const round = (n: number) => Math.round(n * 10) / 10;
    return {
      frames: intervals.length,
      meanMs: round(mean),
      medianMs: round(at(0.5)),
      p95Ms: round(at(0.95)),
      maxMs: round(sorted.at(-1) ?? 0),
      fps: round(1000 / mean),
      smooth: round(intervals.filter((ms) => ms <= 20).length / Math.max(1, intervals.length)),
      longTasks,
      maxRows,
    };
  });
}

test("a 1,000-message session keeps a bounded number of rows, scrolls smoothly, and keeps following, jumping and card state", async ({
  baseURL: _baseURL,
}, info) => {
  test.setTimeout(180_000);
  const seeded = seedTranscript(world, { sessionId: "22222222-2222-4222-8222-222222222222", model: "fixture-model", messages: longConversation(250) });
  const { app, page } = await seeded.launch({ theme: "dark" });
  try {
    const list = page.locator("[data-conversation]");
    await expect(page.getByText("模块 250 有一处可以简化：")).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => Number(await list.getAttribute("data-count"))).toBeGreaterThanOrEqual(1000);
    const items = Number(await list.getAttribute("data-count"));
    // Opening a session shows its end.
    await expect.poll(() => distanceToBottom(page)).toBeLessThan(4);
    const initialRows = await page.locator("[data-message-row]").count();
    expect(initialRows).toBeLessThan(80);

    const stats = await measureScrolling(page);
    const record = { messages: 1000, items, initialRows, ...stats };
    console.log(`long session scroll: ${JSON.stringify(record)}`);
    info.annotations.push({ type: "performance", description: JSON.stringify(record) });
    // Only rows near the viewport are in the document, however far the list scrolls.
    expect(stats.maxRows).toBeLessThan(80);
    expect(stats.frames).toBeGreaterThan(20);
    // Timing depends on the machine; this bound only catches a list that stops being interactive.
    expect(stats.medianMs).toBeLessThan(100);

    // A card's open state survives its row leaving the document.
    await scroller(page).evaluate((el) => {
      el.scrollTop = 0;
    });
    const first = page.locator('[data-message-row="toolu_seed_1"]');
    await expect(first.getByText("module-1.test.ts")).toBeVisible();
    await first.getByRole("button", { name: /ls src\/module-1$/ }).click();
    await expect(first.getByText("module-1.test.ts")).toHaveCount(0);
    // The row holding focus stays drawn; let go of it so it can leave.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await scroller(page).evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(first).toHaveCount(0);
    await scroller(page).evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(first.getByRole("button", { name: /ls src\/module-1$/ })).toBeVisible();
    await expect(first.getByText("module-1.test.ts")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "回到最新" })).toBeVisible();
    await page.getByRole("button", { name: "回到最新" }).click();
    await expect.poll(() => distanceToBottom(page)).toBeLessThan(4);

    // A new turn streams in at the bottom while the list follows it.
    world.fixture.script([
      { kind: "tool", name: "Read", input: { file_path: join(world.project, "README.md") } },
      { kind: "text", text: `${"长回复的一行。\n\n".repeat(40)}读完了。` },
    ]);
    await send(page, "读一下 README");
    await expect(page.getByText("读完了。")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => distanceToBottom(page)).toBeLessThan(4);
    expect(world.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(world.fixture.requests[0]?.messages)).toContain("第 1 个问题：检查模块 1");

    // A timeline decision leads to its tool call, even when that row is scrolled out of the document.
    await scroller(page).evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(page.locator('[data-message-row="toolu_1"]')).toHaveCount(0);
    await page.getByRole("button", { name: "详情面板", exact: true }).click();
    await page.getByRole("tab", { name: "时间线", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "详情面板" });
    const decision = panel.getByRole("listbox", { name: "记录" }).locator('[data-entry^="decision:"]').filter({ hasText: "Read" });
    await expect(decision).toHaveCount(1, { timeout: 20_000 });
    await decision.click();
    await panel.getByRole("button", { name: "在对话中查看" }).click();
    const read = page.locator('[data-message-row="toolu_1"]');
    await expect(read).toBeInViewport();
    await expect(read).toHaveAttribute("data-revealed", "true");
    await expect(read).toBeFocused();
  } finally {
    await app.close();
  }
});
