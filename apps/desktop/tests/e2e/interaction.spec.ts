import { measure } from "../helpers/interactionMetrics";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject as open, send } from "../helpers/agent";

let world: AgentWorld;
const openProject = () => open(world);

test.beforeEach(async () => {
  world = await createAgentWorld();
});

test.afterEach(async () => {
  await world.fixture.close();
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("capability metadata renders renamed tools and their permission previews in Electron", async ({ browserName: _browserName }, info) => {
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "capability.md"), content: "metadata diff preview\n" } },
    { kind: "tool", name: "Bash", input: { command: "echo capability-terminal-output" } },
    { kind: "text", text: "Capability tools finished." },
  ]);
  const { app, page } = await openProject();
  try {
    // Only the test IPC boundary renames these tools. Real SDK metadata,
    // requests, approvals and execution still come from the Agent process.
    await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      const original = contents.send.bind(contents);
      const rename = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(rename);
        if (!value || typeof value !== "object") return value;
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            (key === "name" || key === "toolName") && item === "Write"
              ? "Save_file"
              : (key === "name" || key === "toolName") && item === "Bash"
                ? "Run_project"
                : rename(item),
          ]),
        );
      };
      contents.send = (channel, ...args) => original(channel, ...args.map((value) => (channel === "agent:event" ? rename(value) : value)));
    });
    await send(page, "Run capability tools.");
    await expect(page.getByText("允许 Easy Agent 创建文件")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("metadata diff preview", { exact: true }).first()).toBeVisible();
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("capability-permission.png") });
    await page.getByRole("button", { name: /^允许一次/ }).click();
    await expect(page.getByText("允许 Easy Agent 运行命令")).toBeVisible({ timeout: 20_000 });
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("capability-command-permission.png") });
    await page.getByRole("button", { name: /^允许一次/ }).click();
    await expect(page.getByText("Capability tools finished.")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Save_file", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Run_project", { exact: true })).toBeVisible();
    await page
      .locator("[data-command]")
      .getByRole("button", { name: /echo capability-terminal-output/ })
      .click();
    await expect(page.getByText("capability-terminal-output", { exact: true })).toBeVisible();
    expect(readFileSync(join(world.project, "capability.md"), "utf8")).toBe("metadata diff preview\n");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("capability-results.png") });
  } finally {
    await app.close();
  }
});

test("permission requests are answered from the card, and the change shows in the panel", async () => {
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "notes.md"), content: "one\ntwo\n" } },
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "denied.md"), content: "x" } },
    { kind: "text", text: "写好了一个文件。" },
  ]);
  const { app, page } = await openProject();
  try {
    await send(page, "写两个文件");
    await expect(page.getByText("允许 Easy Agent 创建文件")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("textbox", { name: "消息" })).toHaveAttribute("placeholder", "先处理上面的请求；现在发送会排在后面");
    await page.getByRole("button", { name: /^允许一次/ }).click();
    await expect(page.getByText("已允许一次")).toBeVisible();

    await expect(page.getByText("允许 Easy Agent 创建文件")).toBeVisible({ timeout: 20_000 });
    // A shortcut only belongs to the request that has explicit keyboard focus.
    await page.locator("[data-request-card]").focus();
    await page.keyboard.press("3");
    await expect(page.getByRole("button", { name: "已拒绝 denied.md" })).toBeVisible();
    await expect(page.getByText("写好了一个文件。")).toBeVisible({ timeout: 20_000 });
    expect(readFileSync(join(world.project, "notes.md"), "utf8")).toBe("one\ntwo\n");
    expect(existsSync(join(world.project, "denied.md"))).toBe(false);

    await page.getByRole("button", { name: "详情面板" }).click();
    const panel = page.getByRole("complementary", { name: "详情面板" });
    await expect(panel.getByText("notes.md")).toBeVisible();
    await expect(panel.getByText("denied.md")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("a plan is approved from its card and the implementation turn follows", async () => {
  world.fixture.script([
    { kind: "tool", name: "ExitPlanMode", input: { summary: "改 README", plan: "# 计划\n\n1. 把 README 的标题改成 Demo project" } },
    { kind: "text", text: "按计划改好了。" },
  ]);
  const { app, page } = await openProject();
  try {
    await page.getByRole("button", { name: "询问", exact: true }).click();
    await page.getByRole("menuitem", { name: /计划/ }).click();
    await send(page, "先出计划");
    await expect(page.getByText("计划已就绪，等你确认")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("把 README 的标题改成 Demo project")).toBeVisible();
    await page.getByRole("button", { name: /^批准并执行/ }).click();
    await expect(page.getByText("已批准计划")).toBeVisible();
    await expect(page.getByText("按计划改好了。")).toBeVisible({ timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("a question is answered by picking an option", async () => {
  world.fixture.script([
    {
      kind: "tool",
      name: "AskUserQuestion",
      input: {
        questions: [{ question: "用哪个包管理器？", header: "工具", options: [{ label: "npm", description: "仓库现在用的" }, { label: "pnpm" }] }],
      },
    },
    { kind: "text", text: "好，用 npm。" },
  ]);
  const { app, page } = await openProject();
  try {
    const clock = await measure(page, world.fixture, "好，用 npm。");
    await send(page, "问我一个问题");
    await expect(page.getByText("需要你做个选择")).toBeVisible({ timeout: 20_000 });
    const choice = page.getByRole("button", { name: /npm 仓库现在用的/ });
    await clock.visible(choice);
    await choice.click();
    const submit = page.getByRole("button", { name: /^提交/ });
    await submit.click();
    await expect(page.getByText("已回答 1 个问题")).toBeVisible();
    await expect(page.getByText("好，用 npm。")).toBeVisible({ timeout: 20_000 });
    const answer = JSON.stringify(world.fixture.requests.at(-1)?.messages);
    expect(answer).toContain("npm");
    expect(await clock.finish("answer-question")).toMatchObject({ approvalClicks: 0, questionReplies: 1, automaticCalls: 0 });
  } finally {
    await app.close();
  }
});

test("the permission mode switches while a turn runs", async () => {
  world.fixture.script([{ kind: "text", text: "慢慢回答。", delayMs: 3000 }]);
  const { app, page } = await openProject();
  try {
    await send(page, "开始");
    await expect(page.getByRole("button", { name: "中断" })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "询问", exact: true }).click();
    await page.getByRole("menuitem", { name: /自动/ }).click();
    await expect(page.getByText("已切换到自动模式")).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("button", { name: "中断" })).toBeVisible();
    await expect(page.getByText("慢慢回答。")).toBeVisible({ timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("slash offers skills and Agent commands, and UI aliases open their control", async () => {
  const { app, page } = await openProject();
  try {
    const input = page.getByRole("textbox", { name: "消息" });
    await input.fill("/");
    const menu = page.getByRole("listbox", { name: "技能与命令" });
    await expect(menu.getByRole("option", { name: /\/compact/ })).toBeVisible();
    await expect(menu.getByRole("option", { name: /\/init/ })).toBeVisible();
    // Window actions follow the skills and Agent commands.
    const names = await menu.getByRole("option").allInnerTexts();
    expect(names.findIndex((name) => name.includes("/compact"))).toBeLessThan(names.findIndex((name) => name.includes("切换模型")));

    await input.fill("/mo");
    await expect(menu.getByRole("option", { name: /切换模型/ })).toBeVisible();
    await input.press("Enter");
    await expect(page.getByPlaceholder("搜索已配置的模型")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("@ completes workspace files and images go to the model", async () => {
  world.fixture.script([{ kind: "text", text: "看到了一个像素。" }]);
  const { app, page } = await openProject();
  try {
    const input = page.getByRole("textbox", { name: "消息" });
    await input.fill("看看 @REA");
    const files = page.getByRole("listbox", { name: "文件" });
    await expect(files.getByRole("option", { name: /README\.md/ })).toBeVisible();
    await input.press("Enter");
    await expect(input).toHaveValue("看看 @README.md ");

    await page.getByLabel("选择图片").setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") });
    await expect(page.getByRole("button", { name: "移除附件" })).toBeAttached();
    await input.press("Enter");
    await expect(page.getByText("看到了一个像素。")).toBeVisible({ timeout: 20_000 });
    const sent = JSON.stringify(world.fixture.requests.at(-1)?.messages);
    expect(sent).toContain('"type":"image"');
    expect(sent).toContain("@README.md");
  } finally {
    await app.close();
  }
});

test("a session exports to Markdown", async () => {
  world.fixture.script([{ kind: "text", text: "导出这段回答。" }]);
  const { app, page } = await openProject();
  const target = join(world.project, "..", "export.md");
  try {
    await send(page, "准备导出");
    await expect(page.getByText("导出这段回答。")).toBeVisible({ timeout: 20_000 });
    await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as typeof dialog.showSaveDialog;
    }, target);
    await page.getByRole("button", { name: "会话操作" }).click();
    await page.getByRole("menuitem", { name: "导出为 Markdown" }).click();
    await expect(page.getByText("已导出")).toBeVisible();
    const markdown = readFileSync(target, "utf8");
    expect(markdown).toContain("# 准备导出");
    expect(markdown).toContain("## 你\n\n准备导出");
    expect(markdown).toContain("## Easy Agent\n\n导出这段回答。");
  } finally {
    await app.close();
  }
});

test("Auto review explains failed forced calls, then retries without replaying the pending action", async () => {
  const first = join(world.project, "pending-review.txt");
  const second = join(world.project, "reviewed.txt");
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: first, content: "first" } },
    { kind: "error", status: 400, message: "unsupported tool choice" },
    { kind: "tool", name: "Write", input: { file_path: second, content: "second" } },
    { kind: "tool", name: "classify_result", input: { decision: "allow", reason: "workspace edit" } },
    { kind: "text", text: "自动审核测试完成" },
  ]);
  const { app, page } = await openProject();
  try {
    await page.getByRole("button", { name: "询问", exact: true }).click();
    await page.getByRole("menuitem", { name: /自动/ }).click();
    const clock = await measure(page, world.fixture, "自动审核测试完成");
    await send(page, "创建两个测试文件");
    await clock.visible(page.getByRole("button", { name: "拒绝", exact: true }));
    await expect(page.getByRole("button", { name: "自动审核已暂停" })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/当前连接不支持这次自动审核/)).toBeVisible();
    await page.getByRole("button", { name: "下次调用重试自动审核" }).click();
    await expect(page.getByRole("button", { name: "自动", exact: true })).toBeVisible();
    expect(existsSync(first)).toBe(false);
    await page.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(page.getByText("自动审核测试完成")).toBeVisible({ timeout: 20_000 });
    expect(existsSync(first)).toBe(false);
    expect(readFileSync(second, "utf8")).toBe("second");
    expect(await clock.finish("auto-recover")).toMatchObject({
      prompts: 1,
      decisions: 1,
      automaticCalls: 1,
      approvalClicks: 1,
      calls: 2,
      bash: 0,
      main: 3,
      reviews: 2,
      turn: "completed",
    });
  } finally {
    await app.close();
  }
});
