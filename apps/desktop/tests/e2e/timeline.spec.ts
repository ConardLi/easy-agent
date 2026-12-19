import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send, sessionRow } from "../helpers/agent";
import { launchApp } from "../helpers/app";
import { completedTraceReads, controlTrace, restoreTrace } from "../helpers/traceReplay";

const SECRET = "sk-ant-TIMELINEabcdefghijklmnop1234";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

function setTraceLevel(level: "summary" | "full") {
  const file = join(world.home, ".easy-agent", "settings.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), harnesses: { default: { trace: { level } } } }));
}

const readme = () => ({ kind: "tool" as const, name: "Read", input: { file_path: join(world.project, "README.md") } });

async function openTimeline(page: Page): Promise<Locator> {
  const panel = page.getByRole("complementary", { name: "详情面板" });
  if (!(await panel.isVisible())) await page.getByRole("button", { name: "详情面板", exact: true }).click();
  await page.getByRole("tab", { name: "时间线", exact: true }).click();
  return panel;
}

async function idle(page: Page) {
  await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 30_000 });
}

/** The fact a detail shows under `label`. */
const fact = (scope: Locator, label: string) => scope.locator(`[data-fact="${label}"] dd`);

test("each request the model received and each decision is listed, linked both ways, and nothing reaches the model", async () => {
  test.setTimeout(90_000);
  setTraceLevel("full");
  world.fixture.script([readme(), { kind: "text", text: "读完了。" }]);
  const { app, page } = await openProject(world);
  try {
    await send(page, `读一下 README，密钥 ${SECRET}`);
    await expect(page.getByText("读完了。")).toBeVisible({ timeout: 30_000 });
    await idle(page);
    expect(world.fixture.requests).toHaveLength(2);

    // The context panel's latest request, to compare with.
    await page.getByRole("button", { name: "详情面板", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "详情面板" });
    await page.getByRole("tab", { name: "上下文", exact: true }).click();
    await expect(panel.getByText("最近实际请求", { exact: true })).toBeVisible({ timeout: 20_000 });
    const contextText = await panel.locator("[data-context-detail]").innerText();

    await openTimeline(page);
    const list = panel.getByRole("tree", { name: "记录" });
    const requests = list.locator('[data-entry^="request:"]');
    await expect(requests).toHaveCount(2, { timeout: 20_000 });
    await expect(panel.getByText("trace.level: full")).toBeVisible();
    const read = list.locator('[data-entry^="decision:"]').filter({ hasText: "权限" }).filter({ hasText: "Read" });
    await expect(read).toHaveCount(1);
    // The permission check of the tool call sits under the request that made the call.
    const ids = await requests.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-entry")?.slice("request:".length) ?? ""));
    const order = await list.locator("[data-entry]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-entry")));
    expect(order.indexOf(`request:${ids[0]}`)).toBeLessThan(order.indexOf((await read.getAttribute("data-entry")) ?? ""));
    expect(await read.evaluate((row) => Number.parseInt((row as HTMLElement).style.paddingLeft, 10))).toBeGreaterThan(12);

    // Every request agrees with what the provider received.
    for (const [i, id] of ids.entries()) {
      await list.locator(`[data-entry="request:${id}"]`).click();
      const detail = panel.locator(`[data-request-detail="${id}"]`);
      const sent = world.fixture.requests[i];
      await expect(fact(detail, "模型")).toHaveText(String(sent.body.model));
      await expect(fact(detail, "大小")).toHaveText(`${sent.bodyBytes.toLocaleString("en-US")} B`);
      await expect(fact(detail, "协议")).toHaveText("anthropic");
      if (i === ids.length - 1) {
        // The latest main request is the one the context panel shows, with the same size.
        await expect(detail.locator("[data-context-match]")).toBeVisible();
        expect(contextText).toContain(id);
        expect(contextText).toContain(`${sent.bodyBytes.toLocaleString("en-US")} B`);
      } else {
        await expect(detail.locator("[data-context-match]")).toHaveCount(0);
        await expect(detail.locator('[data-linked^="decision:"]').filter({ hasText: "Read" })).toHaveCount(1);
      }
      // The body as sent, redacted before it was written.
      await expect(detail.locator("[data-content-status]")).toHaveAttribute("data-content-status", "recorded");
      await detail.getByRole("button", { name: "展开正文", exact: true }).click();
      const body = detail.locator('[data-body="请求正文"] pre');
      await expect(body).toBeVisible({ timeout: 20_000 });
      const parsed = JSON.parse(await body.innerText()) as { model: string; messages: unknown[] };
      expect(parsed.model).toBe(sent.body.model);
      expect(parsed.messages).toHaveLength(sent.messages.length);
      const text = await body.innerText();
      expect(text).not.toContain(SECRET);
      expect(text).toContain("[redacted:anthropic_key]");
      await expect(detail.locator("[data-redaction]")).toContainText("已脱敏");
      await detail.getByRole("button", { name: "返回记录列表" }).click();
    }

    // Decision → the request it came from → the decision again, then back out with the keyboard.
    await read.click();
    const decision = panel.locator("[data-decision-detail]");
    await expect(decision.locator('[data-detail="tool"] dd')).toHaveText("Read");
    await expect(fact(decision, "做出决定的组件")).toHaveText("permissions");
    await decision.getByRole("button", { name: "来源请求" }).click();
    await expect(panel.locator(`[data-request-detail="${ids[0]}"]`)).toBeVisible();
    await panel.getByRole("button", { name: "返回上一条记录" }).press("Escape");
    await expect(decision).toBeVisible();
    await decision.getByRole("button", { name: "返回记录列表" }).press("Escape");
    await expect(list).toBeVisible();

    // Keyboard: the list moves with the arrows and opens with Enter. The turn comes first and folds with ←.
    await list.focus();
    await list.press("Home");
    const turn = list.getByRole("treeitem", { name: /读一下 README/ });
    await expect(turn).toHaveAttribute("aria-selected", "true");
    await list.press("ArrowLeft");
    await expect(turn).toHaveAttribute("aria-expanded", "false");
    await expect(list.locator("[data-entry]")).toHaveCount(0);
    await list.press("ArrowRight");
    await expect(turn).toHaveAttribute("aria-expanded", "true");
    await list.press("ArrowDown");
    await expect(list.locator('[aria-selected="true"]')).toHaveAttribute("data-entry", `request:${ids[0]}`);
    await list.press("ArrowDown");
    await list.press("Enter");
    await expect(panel.locator("[data-decision-detail], [data-request-detail]")).toBeVisible();
    await panel.getByRole("button", { name: "返回记录列表" }).press("Escape");

    // Filters ask the Agent for one kind of record.
    await panel.getByRole("button", { name: "决定", exact: true }).click();
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(0);
    await expect(read).toHaveCount(1);
    await panel.getByLabel("决定类型").selectOption({ label: "Hook" });
    await expect(panel.getByRole("note").filter({ hasText: "还没有记录" })).toBeVisible();
    await panel.getByRole("button", { name: "请求", exact: true }).click();
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2);
    await panel.getByLabel("请求用途").selectOption({ label: "主请求" });
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2);
    await panel.getByRole("button", { name: "全部", exact: true }).click();

    // The latest request leads to the context panel; a decision to the setting behind it.
    await list.locator(`[data-entry="request:${ids[1]}"]`).click();
    await panel.getByRole("button", { name: "查看上下文" }).click();
    await expect(page.getByRole("tab", { name: "上下文", exact: true })).toHaveAttribute("aria-selected", "true");
    // Coming back shows the record that was open.
    await openTimeline(page);
    await expect(panel.locator(`[data-request-detail="${ids[1]}"]`)).toBeVisible();
    await panel.getByRole("button", { name: "返回记录列表" }).click();
    await read.click();
    await panel.getByRole("button", { name: "在 Harness 中配置" }).click();
    await expect(page.locator('[data-harness="default"] [data-row="permissions.mode"]')).toBeFocused();

    // Reading records never sent anything to the model.
    expect(world.fixture.requests).toHaveLength(2);
  } finally {
    await app.close();
  }
});

/** The saved session whose record file holds `requestId`. */
function sessionWith(requestId: string): string {
  const projects = join(world.home, ".easy-agent", "projects");
  for (const dir of readdirSync(projects)) {
    for (const file of readdirSync(join(projects, dir))) {
      if (file.endsWith(".trace.ndjson") && readFileSync(join(projects, dir, file), "utf8").includes(requestId)) return file.slice(0, -".trace.ndjson".length);
    }
  }
  throw new Error(`No record file holds ${requestId}`);
}

const requestIds = (list: Locator) =>
  list.locator('[data-entry^="request:"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("data-entry")?.slice("request:".length) ?? ""));

test("records show while a turn streams, a saved session reads its file after a restart, and a late answer stays with its session", async () => {
  test.setTimeout(150_000);
  world.fixture.script([readme(), { kind: "text", text: "慢慢回答。", delayMs: 5000 }]);
  const first = await openProject(world);
  let firstIds: string[];
  try {
    const { page } = first;
    await send(page, "第一个会话");
    const panel = await openTimeline(page);
    const list = panel.getByRole("tree", { name: "记录" });
    // The finished request and its decision are readable while the next request is still streaming.
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(1, { timeout: 20_000 });
    await expect(panel.locator("[data-inflight]")).toHaveCount(1);
    await expect(list.locator('[data-entry^="decision:"]').filter({ hasText: "Read" })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "中断" })).toBeVisible();
    await expect(page.getByText("慢慢回答。")).toBeVisible({ timeout: 30_000 });
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2, { timeout: 20_000 });
    await expect(panel.locator("[data-inflight]")).toHaveCount(0);
    firstIds = await requestIds(list);
    await idle(page);

    world.fixture.script([{ kind: "text", text: "第二个会话的回答。" }]);
    await page.getByRole("button", { name: /^新建会话/ }).click();
    await send(page, "第二个会话");
    await expect(page.getByText("第二个会话的回答。")).toBeVisible({ timeout: 20_000 });
    await idle(page);
  } finally {
    await first.app.close();
  }
  expect(world.fixture.requests).toHaveLength(3);

  const second = await launchApp({ userData: first.userData, env: world.env });
  try {
    const { app, page } = second;
    await expect(page.getByText("第二个会话的回答。")).toBeVisible({ timeout: 20_000 });
    const panel = await openTimeline(page);
    const list = panel.getByRole("tree", { name: "记录" });
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(1, { timeout: 20_000 });
    const secondIds = await requestIds(list);

    // Hold the first session's answer, open it, and move on before the answer comes.
    await controlTrace(app, { sessionId: sessionWith(firstIds[0]), delay: 3000 });
    await sessionRow(page, "第一个会话").click();
    await expect(panel.getByRole("status").filter({ hasText: "正在读取记录" })).toBeVisible({ timeout: 20_000 });
    await sessionRow(page, "第二个会话").click();
    await expect(page.getByText("第二个会话的回答。")).toBeVisible();
    await expect.poll(() => completedTraceReads(app), { timeout: 20_000 }).toBeGreaterThan(0);
    expect(await requestIds(list)).toEqual(secondIds);
    await restoreTrace(app);

    // The answer was kept for the session it was read for: the saved session's records, from its file.
    await sessionRow(page, "第一个会话").click();
    await expect(page.getByText("慢慢回答。")).toBeVisible({ timeout: 20_000 });
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2, { timeout: 20_000 });
    expect(await requestIds(list)).toEqual(firstIds);
    await expect(list.locator('[data-entry^="decision:"]').filter({ hasText: "Read" })).toHaveCount(1);
    expect(world.fixture.requests).toHaveLength(3);
  } finally {
    await second.app.close();
  }
});

test("a long session pages in, and a failed or cancelled read can be tried again", async () => {
  test.setTimeout(150_000);
  const calls = Array.from({ length: 110 }, () => ({ name: "Read", input: { file_path: join(world.project, "README.md") } }));
  world.fixture.script([
    { kind: "tools", calls },
    { kind: "text", text: "都读完了。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "把 README 读很多遍");
    await expect(page.getByText("都读完了。")).toBeVisible({ timeout: 60_000 });
    await idle(page);
    const panel = await openTimeline(page);
    const list = panel.getByRole("tree", { name: "记录" });
    const rows = list.locator("[data-entry]");
    await expect(rows).toHaveCount(100, { timeout: 20_000 });
    await expect(panel.getByText("100+")).toBeVisible();

    // The next page fails once, then reads on retry.
    await controlTrace(app, { failures: 1 });
    await panel.getByRole("button", { name: "加载更多", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("记录读取失败（测试）");
    await expect(rows).toHaveCount(100);
    await panel.getByRole("alert").getByRole("button", { name: "重试" }).click();
    await expect(list.locator('[data-entry^="decision:"]').filter({ hasText: "Read" })).toHaveCount(110, { timeout: 20_000 });
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2);
    await expect(panel.getByRole("button", { name: "加载更多", exact: true })).toHaveCount(0);
    const total = await rows.count();

    // Keyboard reaches the last row of a long list and keeps it in view.
    await list.focus();
    await list.press("End");
    const last = list.locator('[aria-selected="true"]');
    await expect(last).toHaveAttribute("data-index", String(total - 1));
    await expect(last).toBeInViewport();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

    // A failed first page.
    await controlTrace(app, { failures: 1 });
    await panel.getByRole("button", { name: "刷新记录" }).click();
    await expect(panel.getByRole("alert")).toContainText("记录读取失败（测试）");
    await panel.getByRole("alert").getByRole("button", { name: "重试" }).click();
    await expect(rows).toHaveCount(100, { timeout: 20_000 });

    // A cancelled read: its answer is dropped when it comes.
    await controlTrace(app, { delay: 3000 });
    await panel.getByRole("button", { name: "刷新记录" }).click();
    await panel.getByRole("status").filter({ hasText: "正在读取记录" }).getByRole("button", { name: "取消" }).click();
    await expect(panel.getByText("已取消读取。")).toBeVisible();
    await expect.poll(() => completedTraceReads(app), { timeout: 20_000 }).toBeGreaterThan(0);
    await expect(panel.getByText("已取消读取。")).toBeVisible();
    await expect(rows).toHaveCount(0);
    await restoreTrace(app);
    await panel.getByRole("button", { name: "重新读取" }).click();
    await expect(rows).toHaveCount(100, { timeout: 20_000 });
    expect(world.fixture.requests).toHaveLength(2);
  } finally {
    await app.close();
  }
});
