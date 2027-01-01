import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createAgentWorld, openProject, send, sessionRow, trustKey, type AgentWorld } from "../helpers/agent";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => world.fixture.close());

function settings(values: Record<string, unknown>) {
  const file = join(world.home, ".easy-agent", "settings.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...values }));
}
function trust() {
  writeFileSync(
    join(world.home, ".easy-agent", "state.json"),
    JSON.stringify({
      version: 1,
      prefs: {},
      projects: { [trustKey(world.project)]: { trusted: true } },
    }),
  );
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
async function preview(page: Page, mode = "询问") {
  await button(page, mode).click();
  await page.getByRole("menuitem", { name: /YOLO/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(world.project);
  const details = dialog.getByText("文件与命令权限详情");
  const roots = dialog.getByText("文件工具可访问", { exact: true });
  await expect(dialog.getByText(world.project, { exact: true }).first()).toBeVisible();
  await expect(roots).toBeHidden();
  await details.click();
  await expect(roots).toBeVisible();
  await details.click();
  await expect(roots).toBeHidden();
  return dialog;
}

test("YOLO is opt-in and temporary, respects denies and preserves the unsent draft", async () => {
  test.setTimeout(60000);
  trust();
  settings({ deny: ["Write(blocked.txt)"] });
  let { app, page } = await openProject(world);
  const put = (name: string) => ({ kind: "tool" as const, name: "Write", input: { file_path: join(world.project, name), content: "done" } });
  world.fixture.script([put("one.txt"), put("two.txt"), put("blocked.txt"), { kind: "text", text: "执行结束。" }]);
  try {
    const prompt = "依次更新三个文件";
    const input = page.getByRole("textbox", { name: "消息" });
    await input.fill(prompt);
    await preview(page);
    await button(page, "取消").click();
    await expect(input).toHaveValue(prompt);
    await preview(page);
    await button(page, "仅本次会话开启").click();
    await expect(button(page, "YOLO")).toBeVisible();
    await expect(input).toHaveValue(prompt);
    await input.press("Enter");
    await expect(page.getByText("执行结束。")).toBeVisible({ timeout: 20000 });
    for (const file of ["one.txt", "two.txt"]) expect(readFileSync(join(world.project, file), "utf8")).toBe("done");
    expect(existsSync(join(world.project, "blocked.txt"))).toBe(false);
    await expect(page.locator("[data-request-card]")).toHaveCount(0);
    await page
      .getByRole("button", { name: /^新建会话/ })
      .first()
      .click();
    await expect(button(page, "询问")).toBeVisible();
    await sessionRow(page, prompt).click();
    await expect(button(page, "YOLO")).toBeVisible();
    await app.close();
    ({ app, page } = await openProject(world));
    await sessionRow(page, prompt).click();
    await expect(page.getByText("执行结束。")).toBeVisible();
    await expect(button(page, "询问")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("switching modes leaves an outstanding request pending and exit restores prompts", async () => {
  trust();
  const file = join(world.project, "pending.txt");
  const put = { kind: "tool" as const, name: "Write", input: { file_path: file, content: "x" } };
  world.fixture.script([put, { kind: "text", text: "已处理。" }, put, { kind: "text", text: "又处理了一次。" }]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "写文件");
    const allow = page.getByRole("button", { name: /^允许一次/ });
    await expect(allow).toBeVisible();
    const dialog = await preview(page);
    await expect(dialog).toContainText("已有的审批请求仍需单独处理");
    await button(page, "仅本次会话开启").click();
    await expect(button(page, "YOLO")).toBeVisible();
    await expect(allow).toBeVisible();
    await page.getByRole("button", { name: /^拒绝/ }).click();
    await expect(page.getByText("已处理。", { exact: true })).toBeVisible();
    expect(existsSync(file)).toBe(false);
    await button(page, "YOLO").click();
    await page.getByRole("menuitem", { name: /退出 YOLO/ }).click();
    await expect(button(page, "询问")).toBeVisible();
    await send(page, "再次写文件");
    await allow.click();
    await expect(page.getByText("又处理了一次。")).toBeVisible();
    expect(readFileSync(file, "utf8")).toBe("x");
    expect(world.fixture.requests).toHaveLength(4);
  } finally {
    await app.close();
  }
});

test("an untrusted workspace cannot enable YOLO", async () => {
  const { app, page } = await openProject(world);
  try {
    const dialog = await preview(page);
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(button(page, "仅本次会话开启")).toBeDisabled();
  } finally {
    await app.close();
  }
});

test("honor the configured mode for fresh sessions and title the first real task", async () => {
  settings({ mode: "auto", autoTitle: true });
  world.fixture.script([
    { kind: "text", text: "你好！" },
    { kind: "text", text: "修好了。" },
    { kind: "text", text: "修复登录后的跳转" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await expect(button(page, "自动")).toBeVisible();
    await send(page, "你好呀！👋");
    await expect(page.getByText("你好！", { exact: true })).toBeVisible();
    await expect(button(page, "自动")).toBeVisible();
    await send(page, "登录后跳到 404，修复这个问题");
    await expect(sessionRow(page, "修复登录后的跳转")).toBeVisible({ timeout: 20000 });
    expect(world.fixture.requests).toHaveLength(3);
    expect(JSON.stringify(world.fixture.requests[2]?.messages)).toContain("跳到 404");
    await button(page, "自动").click();
    await page.getByRole("menuitem", { name: /^计划/ }).click();
    await expect(button(page, "计划")).toBeVisible();
    await page
      .getByRole("button", { name: /^新建会话/ })
      .first()
      .click();
    await expect(button(page, "自动")).toBeVisible();
  } finally {
    await app.close();
  }
});
