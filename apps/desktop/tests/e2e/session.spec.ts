import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, killProcess, openProject as open, rpcChildren, send, sessionRow } from "../helpers/agent";
import { answerFolderDialog, launchApp } from "../helpers/app";

let world: AgentWorld;
const openProject = () => open(world);

test.beforeEach(async () => {
  world = await createAgentWorld();
});

test.afterEach(async () => {
  await world.fixture.close();
});

test("a conversation streams from the Agent and shows up in the session list", async () => {
  world.fixture.script([{ kind: "text", text: "你好，我是测试模型。" }]);
  const { app, page } = await openProject();
  try {
    await send(page, "你好");
    await expect(page.getByText("你好，我是测试模型。")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".rounded-br-\\[6px\\]", { hasText: "你好" })).toBeVisible();
    await expect(sessionRow(page, "你好")).toBeVisible();
    await expect(page.getByRole("button", { name: "发送" })).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a tool call renders as a card with its result", async () => {
  world.fixture.script([
    { kind: "tool", name: "Read", input: { file_path: join(world.project, "README.md") } },
    { kind: "text", text: "读完了，这是一个演示项目。" },
  ]);
  const { app, page } = await openProject();
  try {
    await send(page, "读一下 README");
    await expect(page.getByText("读完了，这是一个演示项目。")).toBeVisible({ timeout: 20_000 });
    const row = page.getByRole("button", { name: /读取\s*README\.md/ });
    await expect(row).toBeVisible();
    await expect(row).toContainText("3 行");
  } finally {
    await app.close();
  }
});

test("interrupting stops the running turn", async () => {
  world.fixture.script([{ kind: "text", text: "这条回复不应该出现。", delayMs: 8000 }]);
  const { app, page } = await openProject();
  try {
    await send(page, "慢慢来");
    const stop = page.getByRole("button", { name: "中断" });
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await stop.click();
    await expect(page.getByText("已中断")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "发送" })).toBeVisible();
    await expect(page.getByText("这条回复不应该出现。")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("the workspace and its last session come back after a restart", async () => {
  world.fixture.script([{ kind: "text", text: "第一次的回答。" }]);
  const first = await openProject();
  await send(first.page, "记住我");
  await expect(first.page.getByText("第一次的回答。")).toBeVisible({ timeout: 20_000 });
  await first.app.close();

  const second = await launchApp({ userData: first.userData, env: world.env });
  try {
    await expect(second.page.getByText("第一次的回答。")).toBeVisible({ timeout: 20_000 });
    await expect(sessionRow(second.page, "记住我")).toBeVisible();
  } finally {
    await second.app.close();
  }
});

test("sessions can be renamed, forked, and deleted", async () => {
  world.fixture.script([{ kind: "text", text: "好的。" }]);
  const { app, page } = await openProject();
  try {
    await send(page, "原来的标题");
    await expect(page.getByText("好的。")).toBeVisible({ timeout: 20_000 });
    const row = sessionRow(page, "原来的标题");
    await expect(row).toBeVisible();

    await row.dblclick();
    const input = page.getByRole("textbox", { name: "会话名称" });
    await input.fill("新的标题");
    await input.press("Enter");
    await expect(sessionRow(page, "新的标题")).toBeVisible();
    await expect(page.locator("header h1")).toHaveText("新的标题");

    await page.getByRole("button", { name: "会话操作" }).click();
    await page.getByRole("menuitem", { name: "分叉会话" }).click();
    await expect(page.getByText("已分叉为新会话")).toBeVisible();
    const fork = sessionRow(page, "新的标题（分叉）");
    await expect(fork).toBeVisible();
    await expect(page.locator("header h1")).toHaveText("新的标题（分叉）");
    await expect(page.getByText("好的。")).toBeVisible();

    await fork.hover();
    await fork.locator("xpath=..").getByRole("button", { name: "更多" }).click();
    await page.getByRole("menuitem", { name: "删除" }).click();
    await expect(page.getByText("会话已删除")).toBeVisible();
    await expect(fork).toHaveCount(0);
    await expect(sessionRow(page, "新的标题")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("an archived session leaves the list and comes back when restored", async () => {
  world.fixture.script([{ kind: "text", text: "好的。" }]);
  const { app, page } = await openProject();
  try {
    await send(page, "要归档的会话");
    await expect(page.getByText("好的。")).toBeVisible({ timeout: 20_000 });
    const row = sessionRow(page, "要归档的会话");
    await expect(row).toBeVisible();

    await row.hover();
    await row.locator("xpath=..").getByRole("button", { name: "更多" }).click();
    await page.getByRole("menuitem", { name: "归档" }).click();
    await expect(page.getByText("会话已归档", { exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    await expect(page.getByPlaceholder("在 demo-project 里想做点什么？")).toBeVisible();

    const archived = page.locator("nav").getByRole("region", { name: "已归档" });
    const heading = archived.getByRole("button", { name: /已归档/ });
    await expect(heading).toHaveAttribute("aria-expanded", "false");
    await expect(heading).toContainText("1");
    await heading.click();
    const kept = archived.getByRole("button", { name: "要归档的会话", exact: true });
    await expect(kept).toBeVisible();
    await kept.hover();
    await kept.locator("xpath=..").getByRole("button", { name: "更多" }).click();
    await expect(page.getByRole("menuitem", { name: "置顶" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "恢复到列表" }).click();
    await expect(page.getByText("会话已恢复", { exact: true })).toBeVisible();
    await expect(archived).toHaveCount(0);
    await expect(row).toBeVisible();
  } finally {
    await app.close();
  }
});

test("after the first turn the session gets a title from the background model", async () => {
  // The fixture world turns titles off so scripted replies stay in order; this test wants them.
  const settingsFile = join(world.home, ".easy-agent", "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(readFileSync(settingsFile, "utf8")), autoTitle: true }));
  world.fixture.script([
    { kind: "text", text: "跳转修好了。" },
    { kind: "text", text: "修复登录后的跳转" },
  ]);
  const { app, page } = await openProject();
  try {
    await send(page, "登录以后跳到了 404，帮我修一下");
    await expect(page.getByText("跳转修好了。")).toBeVisible({ timeout: 20_000 });
    await expect(sessionRow(page, "修复登录后的跳转")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("header h1")).toHaveText("修复登录后的跳转");
    expect(world.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(world.fixture.requests[1]?.messages)).toContain("跳到了 404");
  } finally {
    await app.close();
  }
});

test("a session waiting for approval in another workspace shows on the workspace switcher", async () => {
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "notes.md"), content: "x\n" } },
    { kind: "text", text: "写好了。" },
  ]);
  const other = join(world.home, "other-project");
  mkdirSync(other, { recursive: true });
  const { app, page } = await openProject();
  try {
    await send(page, "写一个文件");
    await expect(page.getByRole("button", { name: "允许一次" })).toBeVisible({ timeout: 20_000 });
    if (process.platform === "darwin") await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(1);

    const switcher = page.locator("aside").getByRole("button", { name: /demo-project/ });
    await switcher.click();
    await answerFolderDialog(app, other);
    await page.getByRole("menuitem", { name: /打开文件夹/ }).click();
    await expect(page.getByPlaceholder("在 other-project 里想做点什么？")).toBeVisible({ timeout: 20_000 });
    const badge = page.locator("aside").getByRole("status", { name: "其他工作区有 1 个会话在等你" });
    await expect(badge).toHaveText("1");

    await page
      .locator("aside")
      .getByRole("button", { name: /other-project/ })
      .click();
    const entry = page.getByRole("menuitem", { name: /demo-project/ });
    await expect(entry).toContainText("1 个待确认");
    await entry.click();
    await expect(badge).toHaveCount(0);
    await sessionRow(page, "写一个文件").click();
    await page.getByRole("button", { name: "允许一次" }).click();
    await expect(page.getByText("写好了。")).toBeVisible({ timeout: 20_000 });
    if (process.platform === "darwin") await expect.poll(() => app.evaluate(({ app }) => app.getBadgeCount())).toBe(0);
  } finally {
    await app.close();
  }
});

test("switching the permission mode is reported in the conversation", async () => {
  world.fixture.script([{ kind: "text", text: "收到。" }]);
  const { app, page } = await openProject();
  try {
    await send(page, "开始");
    await expect(page.getByText("收到。")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "询问", exact: true }).click();
    await page.getByRole("menuitem", { name: /计划/ }).click();
    await expect(page.getByText("已切换到计划模式")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("button", { name: "计划", exact: true })).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a crashed Agent process restarts and reopens its sessions", async () => {
  world.fixture.script([
    { kind: "text", text: "崩溃前的回答。" },
    { kind: "text", text: "重启后的回答。" },
  ]);
  const { app, page } = await openProject();
  try {
    await send(page, "第一句");
    await expect(page.getByText("崩溃前的回答。")).toBeVisible({ timeout: 20_000 });
    // Between turns: a turn cut off by the crash is covered by the next test.
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });

    // Kill the workspace's `eagent --rpc` child of the app.
    const children = rpcChildren(app.process().pid ?? 0);
    expect(children.length).toBeGreaterThan(0);
    for (const pid of children) killProcess(pid);
    await expect(page.getByText("Agent 进程退出了，正在重新启动。")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Agent 进程退出了，正在重新启动。")).toHaveCount(0, { timeout: 20_000 });
    // The composer takes input again once the restarted process is ready.
    await expect(page.getByPlaceholder("继续对话")).toBeVisible({ timeout: 20_000 });

    await expect(page.getByText("崩溃前的回答。")).toBeVisible();
    await send(page, "第二句");
    await expect(page.getByText("重启后的回答。")).toBeVisible({ timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("a turn running when the Agent process dies ends with it, and the composer takes input after the restart", async () => {
  world.fixture.script([
    { kind: "text", text: "不会说完的回答。", delayMs: 30_000 },
    { kind: "text", text: "重启后接着回答。" },
  ]);
  const { app, page } = await openProject();
  try {
    await send(page, "第一句");
    await expect(page.getByRole("button", { name: "中断" })).toBeVisible({ timeout: 20_000 });
    // Kill while the model is answering: the request is out and its reply is held back.
    await expect.poll(() => world.fixture.requests.length, { timeout: 20_000 }).toBe(1);
    const children = rpcChildren(app.process().pid ?? 0);
    expect(children.length).toBeGreaterThan(0);
    for (const pid of children) killProcess(pid);
    await expect(page.getByText("Agent 进程退出了，这一轮停下了")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0);
    await expect(page.getByPlaceholder("继续对话")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("textbox", { name: "消息" })).toBeEditable();
    // The restarted process runs the next turn: the request reaches the model and the answer shows.
    await send(page, "第二句");
    await expect(page.getByText("重启后接着回答。")).toBeVisible({ timeout: 20_000 });
    expect(world.fixture.requests.length).toBe(2);
    // The resumed session still has the prompt of the turn the crash cut off.
    expect(JSON.stringify(world.fixture.requests[1]?.messages)).toContain("第一句");
  } finally {
    await app.close();
  }
});

test("reloading the window picks the open session back up from the Agent", async () => {
  world.fixture.script([{ kind: "text", text: "刷新前的回答。" }]);
  const { app, page } = await openProject();
  try {
    await send(page, "刷新试试");
    await expect(page.getByText("刷新前的回答。")).toBeVisible({ timeout: 20_000 });
    await page.reload();
    await expect(page.getByText("刷新前的回答。")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "发送" })).toBeVisible();
  } finally {
    await app.close();
  }
});
