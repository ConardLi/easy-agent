import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ElectronApplication, expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send, sessionRow } from "../helpers/agent";
import { answerFolderDialog, launchApp } from "../helpers/app";

let world: AgentWorld;

test.beforeEach(async () => {
  world = await createAgentWorld();
});

test.afterEach(async () => {
  await world.fixture.close();
});

const clickMenuItem = (app: ElectronApplication, id: string) =>
  app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    if (!item) throw new Error(`no menu item ${itemId}`);
    item.click();
  }, id);

/** The text the model was sent last in a request, as the user typed it. */
const lastPrompt = (index: number) => {
  const request = world.fixture.requests[index];
  return JSON.stringify(request?.messages.at(-1) ?? null);
};

test("⌘K opens one list of commands and sessions, and ⌘. steps through the permission modes", async () => {
  world.fixture.script([
    { kind: "text", text: "第一个会话的回答。" },
    { kind: "text", text: "第二个会话的回答。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "第一个会话");
    await expect(page.getByText("第一个会话的回答。")).toBeVisible({ timeout: 20_000 });
    await page
      .getByRole("button", { name: /^新建会话/ })
      .first()
      .click();
    await send(page, "第二个会话");
    await expect(page.getByText("第二个会话的回答。")).toBeVisible({ timeout: 20_000 });

    // The sidebar's search button and the menu's ⌘K open the same palette.
    await page.locator("aside").getByRole("button", { name: "搜索" }).click();
    const palette = page.getByRole("dialog", { name: "命令面板" });
    await expect(palette).toBeVisible();
    const search = palette.getByRole("combobox", { name: "搜索会话和命令" });
    await expect(search).toBeFocused();
    for (const group of ["会话", "命令", "权限模式", "设置"]) await expect(palette.getByRole("group", { name: group })).toBeVisible();
    await search.fill("第一个");
    await expect(palette.getByRole("option")).toHaveCount(1);
    await search.press("Enter");
    await expect(palette).toHaveCount(0);
    await expect(page.getByText("第一个会话的回答。")).toBeVisible();
    await expect(page.getByText("第二个会话的回答。")).toHaveCount(0);

    await clickMenuItem(app, "command-palette");
    await expect(palette).toBeVisible();
    await search.fill("资源库");
    await search.press("Enter");
    await expect(page.getByRole("button", { name: "返回对话" })).toBeVisible();
    await page.getByRole("button", { name: "返回对话" }).click();

    // Settings pages are found by name, and the old slash names find their window actions.
    await clickMenuItem(app, "command-palette");
    await search.fill("/diff");
    await expect(palette.getByRole("option", { name: /查看改动/ })).toHaveAttribute("aria-selected", "true");
    await search.press("Escape");
    await expect(palette).toHaveCount(0);

    // ⌘. moves to the next mode, the same order ⇧Tab uses in the composer.
    const mode = page.getByRole("button", { name: "询问", exact: true });
    await expect(mode).toBeVisible();
    await clickMenuItem(app, "cycle-mode");
    await expect(page.getByRole("button", { name: "计划", exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("权限模式：计划")).toBeVisible();
    await page.getByRole("textbox", { name: "消息" }).press("ControlOrMeta+Period");
    await expect(page.getByRole("button", { name: "自动", exact: true })).toBeVisible({ timeout: 10_000 });

    // The palette switches modes too.
    await page.getByRole("textbox", { name: "消息" }).press("ControlOrMeta+k");
    await expect(palette).toBeVisible();
    await search.fill("询问");
    await palette.getByRole("option", { name: /^询问/ }).click();
    await expect(page.getByRole("button", { name: "询问", exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(sessionRow(page, "第二个会话")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a message sent while the Agent works waits in a queue and goes out when the turn ends", async () => {
  world.fixture.script([
    { kind: "text", text: "慢慢回答。", delayMs: 4000 },
    { kind: "text", text: "收到排队的消息。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "先回答这个");
    await expect(page.getByRole("button", { name: "中断" })).toBeVisible({ timeout: 20_000 });
    const input = page.getByRole("textbox", { name: "消息" });
    await input.fill("排队的第一条");
    await input.press("Enter");
    await input.fill("排队的第二条");
    await page.getByRole("button", { name: "排队发送" }).click();
    const queue = page.getByRole("list", { name: "排队的消息" });
    await expect(queue.getByRole("listitem")).toHaveCount(2);
    await expect(queue.getByRole("listitem").first()).toContainText("排队的第一条");
    await queue.getByRole("listitem").nth(1).getByRole("button", { name: "移除" }).click();
    await expect(queue.getByRole("listitem")).toHaveCount(1);

    await expect(page.getByText("慢慢回答。")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("收到排队的消息。")).toBeVisible({ timeout: 20_000 });
    await expect(queue).toHaveCount(0);
    expect(world.fixture.requests).toHaveLength(2);
    expect(lastPrompt(1)).toContain("排队的第一条");
    expect(JSON.stringify(world.fixture.requests[1]?.messages)).not.toContain("排队的第二条");
  } finally {
    await app.close();
  }
});

test("a queued message can join the running turn: it reaches the model after the tool result, in the same turn", async () => {
  world.fixture.script([
    { kind: "tool", name: "Glob", input: { pattern: "*.md", path: world.project }, delayMs: 4000 },
    { kind: "text", text: "跳过了 vendor。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "列一下文档");
    await expect(page.getByRole("button", { name: "中断" })).toBeVisible({ timeout: 20_000 });
    // Insert once the first request is out: a message added before it would join that request.
    await expect.poll(() => world.fixture.requests.length, { timeout: 20_000 }).toBe(1);
    const input = page.getByRole("textbox", { name: "消息" });
    await input.fill("别管 vendor 目录");
    await input.press("Enter");
    const queue = page.getByRole("list", { name: "排队的消息" });
    const item = queue.getByRole("listitem");
    await expect(item).toHaveCount(1);
    await item.getByRole("button", { name: "现在插入" }).click();
    await expect(item).toContainText("下一步前加入");
    await expect(item.getByRole("button", { name: "立即发送" })).toHaveCount(0);

    await expect(page.getByText("跳过了 vendor。")).toBeVisible({ timeout: 20_000 });
    await expect(queue).toHaveCount(0);
    expect(world.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(world.fixture.requests[0]?.messages)).not.toContain("别管 vendor 目录");
    const second = JSON.stringify(world.fixture.requests[1]?.messages);
    expect(second.indexOf("tool_result")).toBeGreaterThan(-1);
    expect(second.indexOf("tool_result")).toBeLessThan(second.indexOf("别管 vendor 目录"));
    await expect(page.getByText("别管 vendor 目录")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("approving an edit shows its diff once, and a failed plan call leaves an error row", async () => {
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "notes.md"), content: "only-once-marker\n" } },
    { kind: "text", text: "写好了。" },
    { kind: "tool", name: "ExitPlanMode", input: { summary: "计划概要" } },
    { kind: "text", text: "不在计划模式。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "写个文件");
    await expect(page.getByText("允许 Easy Agent 创建文件")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("only-once-marker", { exact: true })).toHaveCount(1);
    await page.getByRole("button", { name: /^允许一次/ }).click();
    await expect(page.getByText("写好了。")).toBeVisible({ timeout: 20_000 });

    await send(page, "退出计划");
    await expect(page.getByText("不在计划模式。")).toBeVisible({ timeout: 20_000 });
    // The failed call stays in the conversation as a row whose output holds the error.
    const failed = page.getByRole("button", { name: /ExitPlanMode/ });
    await expect(failed).toBeVisible();
    await failed.click();
    await expect(page.locator("pre").filter({ hasText: /Error: .*ExitPlanMode/ })).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a repository is cloned from a Git address and opened as a workspace", async () => {
  test.setTimeout(90_000);
  // A local bare repository stands in for a remote one.
  const origin = join(world.home, "origin", "sample.git");
  const seed = join(world.home, "seed");
  mkdirSync(seed, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(seed, "init", "-q");
  writeFileSync(join(seed, "HELLO.md"), "# Sample\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init");
  git(world.home, "clone", "-q", "--bare", seed, origin);
  const parent = join(world.home, "code");
  mkdirSync(parent, { recursive: true });

  const { app, page } = await launchApp({ prefs: { theme: "dark" }, env: world.env });
  try {
    await page.getByRole("button", { name: /^克隆仓库/ }).click();
    const dialog = page.getByRole("dialog", { name: "克隆仓库" });
    await answerFolderDialog(app, parent);
    await dialog.getByRole("button", { name: "选择…" }).click();
    await expect(dialog.getByText("~/code", { exact: true })).toBeVisible();

    // An address git cannot read: its output is shown and the dialog stays.
    await dialog.getByRole("textbox", { name: "仓库地址" }).fill(join(world.home, "missing.git"));
    await dialog.getByRole("button", { name: "克隆", exact: true }).click();
    await expect(dialog.getByRole("alert")).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole("alert")).toContainText("missing.git");

    await dialog.getByRole("textbox", { name: "仓库地址" }).fill(origin);
    await expect(dialog.getByText("将创建 ~/code/sample")).toBeVisible();
    await dialog.getByRole("button", { name: "克隆", exact: true }).click();
    await expect(page.getByPlaceholder("在 sample 里想做点什么？")).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toHaveCount(0);
    expect(execFileSync("git", ["-C", join(parent, "sample"), "log", "--format=%s"], { encoding: "utf8" }).trim()).toBe("init");
    await expect(page.locator("aside").getByText("~/code/", { exact: false })).toBeVisible();
  } finally {
    await app.close();
  }
});
