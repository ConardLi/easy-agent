import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send } from "../helpers/agent";
import { launchApp } from "../helpers/app";

let world: AgentWorld;

test.beforeEach(async () => {
  world = await createAgentWorld();
  // User settings apply in an untrusted workspace, so writes go through without a card.
  const file = join(world.home, ".easy-agent", "settings.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), allow: ["Write"] }));
});

test.afterEach(async () => {
  await world.fixture.close();
});

/** Open the rewind menu of the prompt that reads `text`. */
async function rewindMenu(page: Page, text: string): Promise<void> {
  const message = page.locator(".group\\/user").filter({ hasText: text });
  await message.hover();
  await message.getByRole("button", { name: "回退" }).click();
}

test("rewinding files, the conversation, everything, and forking from a prompt", async () => {
  const file = (name: string) => join(world.project, name);
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: file("notes.md"), content: "one\n" } },
    { kind: "text", text: "写好第一版。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "第一版");
    await expect(page.getByText("写好第一版。")).toBeVisible({ timeout: 20_000 });
    world.fixture.script([
      { kind: "tool", name: "Write", input: { file_path: file("notes.md"), content: "two\n" } },
      { kind: "tool", name: "Write", input: { file_path: file("extra.md"), content: "x\n" } },
      { kind: "text", text: "写好第二版。" },
    ]);
    await send(page, "第二版");
    await expect(page.getByText("写好第二版。")).toBeVisible({ timeout: 20_000 });

    // Files only: the dialog lists what changes; the conversation stays.
    await rewindMenu(page, "第二版");
    await page.getByRole("menuitem", { name: /只回退代码/ }).click();
    const filesDialog = page.getByRole("dialog", { name: "只回退代码" });
    await expect(filesDialog.getByText("notes.md")).toBeVisible();
    await expect(filesDialog.getByText("extra.md")).toBeVisible();
    await filesDialog.getByRole("button", { name: "回退文件" }).click();
    await expect(page.getByText("已把 2 个文件恢复到这条消息之前")).toBeVisible();
    expect(readFileSync(file("notes.md"), "utf8")).toBe("one\n");
    expect(existsSync(file("extra.md"))).toBe(false);
    await expect(page.getByText("写好第二版。")).toBeVisible();

    // Conversation and code: the turn goes, its prompt waits in the composer.
    await rewindMenu(page, "第二版");
    await page.getByRole("menuitem", { name: /回退对话和代码/ }).click();
    await page.getByRole("dialog", { name: "回退对话和代码" }).getByRole("button", { name: "回退", exact: true }).click();
    await expect(page.getByText("写好第二版。")).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "消息" })).toHaveValue("第二版");
    await expect(page.getByText("写好第一版。")).toBeVisible();

    // Every change of the session, from the Changes panel.
    await page.getByRole("button", { name: "详情面板" }).click();
    const panel = page.getByRole("complementary", { name: "详情面板" });
    await expect(panel.getByText("notes.md")).toBeVisible();
    await panel.getByRole("button", { name: "全部回退" }).click();
    const allDialog = page.getByRole("dialog", { name: "全部回退" });
    await expect(allDialog.getByText("notes.md")).toBeVisible();
    await allDialog.getByRole("button", { name: "回退文件" }).click();
    await expect(panel.getByText("还没有文件改动")).toBeVisible();
    expect(existsSync(file("notes.md"))).toBe(false);

    // A fork from the first prompt opens a new session with the prompt in the composer.
    await page.getByRole("textbox", { name: "消息" }).fill("");
    await rewindMenu(page, "第一版");
    await page.getByRole("menuitem", { name: /从这里分叉/ }).click();
    await expect(page.getByText("已从这条消息分叉为新会话")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "消息" })).toHaveValue("第一版");
    await expect(page.getByText("写好第一版。")).toHaveCount(0);
    await expect(page.locator("nav").getByText(/（分叉）/)).toBeVisible();
  } finally {
    await app.close();
  }
});

test("the Changes panel shows one turn at a time, sends line comments, and rewinds one file", async () => {
  const file = (name: string) => join(world.project, name);
  writeFileSync(file("notes.md"), "zero\n");
  world.fixture.script([
    {
      kind: "tools",
      calls: [
        { name: "Read", input: { file_path: file("notes.md") } },
        { name: "Write", input: { file_path: file("notes.md"), content: "one\ntwo\nthree\n" } },
      ],
    },
    { kind: "tool", name: "Write", input: { file_path: file("todo.md"), content: "a\n" } },
    { kind: "text", text: "第一轮写好了。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "第一轮");
    await expect(page.getByText("第一轮写好了。")).toBeVisible({ timeout: 20_000 });
    world.fixture.script([
      { kind: "tool", name: "Write", input: { file_path: file("notes.md"), content: "one\nTWO\nthree\nfour\n" } },
      { kind: "tool", name: "Write", input: { file_path: file("plan.md"), content: "p\n" } },
      { kind: "text", text: "第二轮写好了。" },
    ]);
    await send(page, "第二轮");
    await expect(page.getByText("第二轮写好了。")).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "详情面板" }).click();
    const panel = page.getByRole("complementary", { name: "详情面板" });
    const row = (name: string) => panel.locator(".group\\/file").filter({ hasText: name });
    for (const name of ["notes.md", "todo.md", "plan.md"]) await expect(row(name)).toBeVisible();

    // One turn at a time.
    const pick = async (from: string, turn: RegExp) => {
      await panel.getByRole("button", { name: from }).click();
      await page.getByRole("menuitem", { name: turn }).click();
    };
    await pick("全部轮次", /^第 1 轮/);
    await expect(panel.getByText("这一轮的消息：第一轮")).toBeVisible();
    await expect(row("notes.md")).toBeVisible();
    await expect(row("todo.md")).toBeVisible();
    await expect(row("plan.md")).toHaveCount(0);
    await pick("第 1 轮", /^第 2 轮/);
    await expect(row("plan.md")).toBeVisible();
    await expect(row("todo.md")).toHaveCount(0);

    // A comment on a line goes to the Agent with the file, the line, and the code around it.
    await row("notes.md")
      .getByRole("button", { name: /notes\.md/ })
      .click();
    await row("notes.md").locator("tr", { hasText: "TWO" }).hover();
    await row("notes.md").getByRole("button", { name: "评论第 2 行" }).click();
    await panel.getByRole("textbox", { name: "评论内容" }).fill("这里改回小写");
    await panel.getByRole("button", { name: "添加评论" }).click();
    await expect(panel.getByRole("note", { name: "评论" })).toContainText("这里改回小写");
    const bar = panel.getByRole("region", { name: "待发送的评论" });
    await expect(bar).toContainText("1 条评论待发送");
    world.fixture.script([{ kind: "text", text: "已按评论改好。" }]);
    await bar.getByRole("button", { name: "发给 Agent" }).click();
    await expect(page.getByText("已按评论改好。")).toBeVisible({ timeout: 20_000 });
    await expect(bar).toHaveCount(0);
    const sent = JSON.stringify(world.fixture.requests.at(-1)?.messages);
    expect(sent).toContain("`notes.md` 第 2 行");
    expect(sent).toContain(">+ 2 | TWO");
    expect(sent).toContain(" + 1 | one");
    expect(sent).toContain("这里改回小写");

    // Rewinding one file to before this turn leaves the other files alone.
    await row("notes.md").hover();
    await row("notes.md").getByRole("button", { name: "回退这个文件" }).click();
    const turnDialog = page.getByRole("dialog", { name: "回退这个文件" });
    await expect(turnDialog.getByText(/恢复到这一轮开始之前/)).toBeVisible();
    await expect(turnDialog.getByText("notes.md", { exact: true })).toBeVisible();
    await turnDialog.getByRole("button", { name: "回退文件" }).click();
    await expect(page.getByText("已把 notes.md 恢复到这一轮之前")).toBeVisible();
    expect(readFileSync(file("notes.md"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(readFileSync(file("plan.md"), "utf8")).toBe("p\n");
    expect(readFileSync(file("todo.md"), "utf8")).toBe("a\n");
    await expect(row("notes.md")).toHaveCount(0);
    await expect(row("plan.md")).toBeVisible();

    // Across the session, one file goes back to before the session changed it.
    await pick("第 2 轮", /^全部轮次/);
    await expect(row("notes.md")).toBeVisible();
    await row("todo.md").hover();
    await row("todo.md").getByRole("button", { name: "回退这个文件" }).click();
    const sessionDialog = page.getByRole("dialog", { name: "回退这个文件" });
    await expect(sessionDialog.getByText(/恢复到这个会话第一次改它之前/)).toBeVisible();
    await sessionDialog.getByRole("button", { name: "回退文件" }).click();
    await expect(page.getByText("已把 todo.md 恢复到这个会话改它之前")).toBeVisible();
    expect(existsSync(file("todo.md"))).toBe(false);
    expect(readFileSync(file("notes.md"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(readFileSync(file("plan.md"), "utf8")).toBe("p\n");
    await expect(row("todo.md")).toHaveCount(0);
    await expect(row("notes.md")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("edits a files rewind undid stay out of the Changes panel after a reload and a restart", async () => {
  const file = (name: string) => join(world.project, name);
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: file("kept.md"), content: "one\n" } },
    { kind: "text", text: "写好了 kept。" },
  ]);
  const { app, page, userData } = await openProject(world);
  const panelOf = (p: Page) => p.getByRole("complementary", { name: "详情面板" });
  try {
    await send(page, "写 kept");
    await expect(page.getByText("写好了 kept。")).toBeVisible({ timeout: 20_000 });
    world.fixture.script([
      { kind: "tool", name: "Write", input: { file_path: file("undone.md"), content: "x\n" } },
      { kind: "text", text: "写好了 undone。" },
    ]);
    await send(page, "写 undone");
    await expect(page.getByText("写好了 undone。")).toBeVisible({ timeout: 20_000 });

    await rewindMenu(page, "写 undone");
    await page.getByRole("menuitem", { name: /只回退代码/ }).click();
    await page.getByRole("dialog", { name: "只回退代码" }).getByRole("button", { name: "回退文件" }).click();
    await expect(page.getByText("已把 1 个文件恢复到这条消息之前")).toBeVisible();
    await page.getByRole("button", { name: "详情面板" }).click();
    await expect(panelOf(page).getByText("kept.md")).toBeVisible();
    await expect(panelOf(page).getByText("undone.md")).toHaveCount(0);

    await page.reload();
    await expect(page.getByText("写好了 undone。")).toBeVisible({ timeout: 20_000 });
    if (!(await panelOf(page).isVisible())) await page.getByRole("button", { name: "详情面板" }).click();
    await expect(panelOf(page).getByText("kept.md")).toBeVisible();
    await expect(panelOf(page).getByText("undone.md")).toHaveCount(0);
  } finally {
    await app.close();
  }

  const second = await launchApp({ userData, env: world.env });
  try {
    await expect(second.page.getByText("写好了 undone。")).toBeVisible({ timeout: 20_000 });
    if (!(await panelOf(second.page).isVisible())) await second.page.getByRole("button", { name: "详情面板" }).click();
    await expect(panelOf(second.page).getByText("kept.md")).toBeVisible();
    await expect(panelOf(second.page).getByText("undone.md")).toHaveCount(0);
  } finally {
    await second.app.close();
  }
});

test("regenerating runs the last prompt again in place of its reply", async () => {
  const long = (label: string) => `${label}：${"这是一段足够长的回答，用来显示复制和重新生成按钮。".repeat(6)}`;
  world.fixture.script([{ kind: "text", text: long("第一次回答") }]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "讲讲这个项目");
    await expect(page.getByText(/第一次回答/)).toBeVisible({ timeout: 20_000 });
    world.fixture.script([{ kind: "text", text: long("第二次回答") }]);
    const requests = world.fixture.requests.length;
    await page.getByText(/第一次回答/).hover();
    await page.getByRole("button", { name: "重新生成" }).click();
    await expect(page.getByText(/第二次回答/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/第一次回答/)).toHaveCount(0);
    await expect(page.locator(".group\\/user").filter({ hasText: "讲讲这个项目" })).toHaveCount(1);
    const sent = JSON.stringify(world.fixture.requests[requests]?.messages);
    expect(sent).toContain("讲讲这个项目");
    expect(sent).not.toContain("第一次回答");
  } finally {
    await app.close();
  }
});
