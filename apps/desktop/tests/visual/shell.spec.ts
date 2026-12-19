import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { createAgentWorld, openProject, send } from "../helpers/agent";
import { launchApp } from "../helpers/app";
import { expectEnglish, openProjectInEnglish, sendInEnglish, waitForTurnEnd } from "../helpers/english";
import { replayRequests } from "../helpers/requestReplay";
import { seedSessionRecovery } from "../helpers/sessionRecovery";
import { addBrokenMcpServer } from "../helpers/states";
import { COMPARISON_FIXTURE, CONTEXT_FIXTURE } from "./requestFixtures";
import { prepareRequestView } from "./requestSteps";
import { MASK_SELECTOR, SCENARIOS } from "./scenarios";
import { openState } from "./stateSteps";

/** Check the live layout; optionally capture evidence in the ignored test output directory. */
async function checkLayout(page: Page, target: Locator, info: TestInfo, name = "ui.png") {
  await expect(target).toBeVisible();
  await expect
    .poll(
      async () => {
        const box = await target.boundingBox();
        const viewport = page.viewportSize();
        return (
          !!box &&
          !!viewport &&
          box.width > 0 &&
          box.height > 0 &&
          box.x >= -1 &&
          box.y >= -1 &&
          box.x + box.width <= viewport.width + 1 &&
          box.y + box.height <= viewport.height + 1
        );
      },
      { message: "The primary view must fit within the window" },
    )
    .toBe(true);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), { message: "The page must not overflow horizontally" })
    .toBe(true);
  if (process.env.CAPTURE_UI === "1") {
    await page.mouse.move(0, 0);
    await target.screenshot({ path: info.outputPath(name), animations: "disabled", mask: [page.locator(MASK_SELECTOR)] });
  }
}

for (const scenario of SCENARIOS) {
  test(`client UI: ${scenario.name}`, async ({ baseURL: _baseURL }, info) => {
    if (scenario.resumeModel) {
      const world = await createAgentWorld();
      const seeded = seedSessionRecovery(world);
      if (scenario.resumeModel === "empty") writeFileSync(join(world.home, ".easy-agent", "settings.json"), "{}");
      const { app, page } = await seeded.launch(scenario.prefs);
      try {
        const dialog = page.getByRole("dialog", { name: "选择模型后继续会话" });
        await expect(dialog).toBeVisible({ timeout: 20_000 });
        await expect(dialog.getByText("gpt5-M", { exact: true })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "取消", exact: true })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "新建会话", exact: true })).toBeVisible();
        if (scenario.resumeModel === "empty") {
          await expect(dialog.getByRole("status")).toContainText("还没有可用的模型配置");
          await expect(dialog.getByRole("button", { name: "去配置模型", exact: true })).toBeVisible();
        } else {
          await expect(dialog.getByRole("combobox")).toHaveValue("");
          await expect(dialog.getByRole("button", { name: "恢复会话", exact: true })).toBeDisabled();
          await dialog.getByRole("combobox").selectOption("fixture-model");
          await expect(dialog.getByRole("button", { name: "恢复会话", exact: true })).toBeEnabled();
        }
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        await checkLayout(page, dialog, info);
        expect(world.fixture.requests).toHaveLength(0);
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.state) {
      // MCP connection failures, retries and a 1,000-message session take longer than the default.
      test.setTimeout(90_000);
      const world = await createAgentWorld();
      try {
        const { launched, target } = await openState(world, scenario.state, scenario.prefs);
        try {
          await expect(launched.page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
          await checkLayout(launched.page, target, info);
        } finally {
          await launched.app.close();
        }
      } finally {
        await world.fixture.close();
      }
      return;
    }
    if (scenario.timeline) {
      const world = await createAgentWorld();
      const file = join(world.home, ".easy-agent", "settings.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), harnesses: { default: { trace: { level: "full" } } } }));
      world.fixture.script([
        { kind: "tool", name: "Read", input: { file_path: join(world.project, "README.md") } },
        { kind: "text", text: "读完了。" },
      ]);
      const { app, page } = await openProject(world, scenario.prefs);
      try {
        await send(page, "读一下 README");
        await expect(page.getByText("读完了。")).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });
        await page.getByRole("button", { name: "详情面板", exact: true }).click();
        await page.getByRole("tab", { name: "时间线", exact: true }).click();
        const panel = page.getByRole("complementary", { name: "详情面板" });
        const list = panel.getByRole("tree", { name: "记录" });
        await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2, { timeout: 20_000 });
        await expect(list.locator('[data-entry^="decision:"]').filter({ hasText: "Read" })).toHaveCount(1);
        // The turn's records sit under its prompt, open because it is the latest turn.
        const turn = list.getByRole("treeitem", { name: "读一下 README" });
        await expect(turn).toHaveAttribute("aria-expanded", "true");
        await expect(turn).toContainText("2 个请求");
        await expect(panel.getByText("trace.level: full")).toBeVisible();
        await expect(panel.getByRole("button", { name: "全部", exact: true })).toHaveAttribute("aria-pressed", "true");
        await expect(panel.getByRole("button", { name: "刷新记录" })).toBeEnabled();
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        await page.mouse.move(0, 0);
        await checkLayout(page, panel, info);
        await list.locator('[data-entry^="request:"]').first().click();
        const detail = panel.locator("[data-request-detail]");
        await detail.getByRole("button", { name: "展开正文", exact: true }).click();
        await expect(detail.locator('[data-body="请求正文"] pre')).toBeVisible({ timeout: 20_000 });
        await expect(detail.locator('[data-fact="大小"] dd')).toHaveText(`${world.fixture.requests[0].bodyBytes.toLocaleString("en-US")} B`);
        await expect(detail.locator('[data-linked^="decision:"]')).not.toHaveCount(0);
        await page.mouse.move(0, 0);
        await checkLayout(page, panel, info, "ui-detail.png");
        expect(world.fixture.requests).toHaveLength(2);
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.approveEdit) {
      const world = await createAgentWorld();
      world.fixture.script([
        { kind: "tool", name: "Write", input: { file_path: join(world.project, "notes.md"), content: "第一行\n第二行\n第三行\n" } },
        { kind: "text", text: "写好了。" },
      ]);
      const { app, page } = await openProject(world, scenario.prefs);
      try {
        // A new session: the composer names the model and the mode it will use.
        const input = page.getByRole("textbox", { name: "消息" });
        await expect(input).toHaveAttribute("placeholder", "在 demo-project 里想做点什么？");
        await expect(page.getByRole("button", { name: "选择模型：fixture-model" })).toBeVisible();
        await expect(page.getByRole("button", { name: "询问", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        await checkLayout(page, page.locator("main"), info);

        await send(page, "记一下笔记");
        await expect(page.getByText("允许 Easy Agent 创建文件")).toBeVisible({ timeout: 20_000 });
        // The diff shows once, in the tool card; the request keeps it behind a toggle.
        await expect(page.getByText("第二行", { exact: true })).toHaveCount(1);
        await expect(page.getByRole("button", { name: "展开改动" })).toBeVisible();
        await expect(page.getByRole("button", { name: /^允许一次/ })).toBeEnabled();
        await expect(page.getByRole("button", { name: /^拒绝/ })).toBeEnabled();
        await page.mouse.move(0, 0);
        await checkLayout(page, page.locator("main"), info, "ui-edit.png");
        expect(world.fixture.requests).toHaveLength(1);
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.review) {
      const world = await createAgentWorld();
      const settings = join(world.home, ".easy-agent", "settings.json");
      writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), allow: ["Write"] }));
      const file = (name: string) => join(world.project, name);
      world.fixture.script([
        {
          kind: "tool",
          name: "Write",
          input: { file_path: file("src/parse.ts"), content: "export function parse(input: string) {\n  return input.split(',');\n}\n" },
        },
        { kind: "tool", name: "Write", input: { file_path: file("README.md"), content: "# Demo\n\nParses comma-separated values.\n" } },
        { kind: "text", text: "第一版写好了。" },
      ]);
      const { app, page } = await openProject(world, scenario.prefs);
      try {
        await send(page, "写一个解析函数");
        await expect(page.getByText("第一版写好了。")).toBeVisible({ timeout: 20_000 });
        world.fixture.script([
          {
            kind: "tool",
            name: "Write",
            input: {
              file_path: file("src/parse.ts"),
              content: "export function parse(input: string): string[] {\n  if (!input) return [];\n  return input.split(',').map((part) => part.trim());\n}\n",
            },
          },
          { kind: "tool", name: "Write", input: { file_path: file("src/parse.test.ts"), content: "import { parse } from './parse';\n\nparse('a, b');\n" } },
          { kind: "text", text: "第二版加了空值处理和测试。" },
        ]);
        await send(page, "处理空字符串，再补个测试");
        await expect(page.getByText("第二版加了空值处理和测试。")).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });

        await page.getByRole("button", { name: "详情面板", exact: true }).click();
        const panel = page.getByRole("complementary", { name: "详情面板" });
        const row = (name: string) => panel.locator(".group\\/file").filter({ hasText: name });
        await panel.getByRole("button", { name: "全部轮次" }).click();
        const menu = page.getByRole("menu");
        await expect(menu.getByRole("menuitem")).toHaveCount(3);
        await menu.getByRole("menuitem", { name: /^第 2 轮/ }).click();
        await expect(panel.getByText("这一轮的消息：处理空字符串，再补个测试")).toBeVisible();
        await expect(row("parse.ts")).toBeVisible();
        await expect(row("parse.test.ts")).toBeVisible();
        await expect(row("README.md")).toHaveCount(0);
        await expect(panel.getByRole("button", { name: "全部回退" })).toHaveCount(0);
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        await page.mouse.move(0, 0);
        await checkLayout(page, panel, info);

        await row("parse.ts")
          .getByRole("button", { name: /parse\.ts/ })
          .first()
          .click();
        await row("parse.ts").getByRole("button", { name: "评论第 2 行" }).click();
        await panel.getByRole("textbox", { name: "评论内容" }).fill("空字符串和全是空格的输入都应该返回空数组");
        await panel.getByRole("button", { name: "添加评论" }).click();
        await expect(panel.getByRole("note", { name: "评论" })).toBeVisible();
        const bar = panel.getByRole("region", { name: "待发送的评论" });
        await expect(bar).toContainText("1 条评论待发送");
        await expect(bar.getByRole("button", { name: "发给 Agent" })).toBeEnabled();
        await expect(bar.getByRole("button", { name: "清空" })).toBeEnabled();
        await row("parse.ts").getByRole("button", { name: "评论第 3 行" }).click();
        // The editor stays within the panel even though the code lines scroll sideways.
        await expect(panel.getByRole("button", { name: "添加评论" })).toBeDisabled();
        await expect(panel.getByRole("button", { name: "添加评论" })).toBeInViewport({ ratio: 1 });
        await expect(panel.getByRole("button", { name: "取消" })).toBeInViewport({ ratio: 1 });
        await expect(panel.getByRole("note", { name: "评论" })).toBeInViewport({ ratio: 1 });
        await page.mouse.move(0, 0);
        await checkLayout(page, panel, info, "ui-comment.png");
        // Three requests a turn; nothing goes out until the comments are sent.
        expect(world.fixture.requests).toHaveLength(6);
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.agentPages) {
      const en = scenario.prefs.language === "en";
      const L = en
        ? {
            tabs: [/^Prompt/, /^Tools & Skills/, /^Subagents?/, /^Extensions/, /^Context & Compaction/, /^Features/],
            tools: /^Tools & Skills/,
            extensions: /^Extensions/,
            skillsLink: "Install or remove in the Library",
            mcpLink: "Add or reconnect in the Library",
            broken: "See broken's connection in the Library: Failed to connect",
            library: /^Library/,
            libraryTools: /^Tools/,
            usage: "Open on the Agent page",
            open: "Open default",
          }
        : {
            tabs: [/^提示词/, /^工具与技能/, /^子 Agent/, /^扩展/, /^上下文与压缩/, /^功能/],
            tools: /^工具与技能/,
            extensions: /^扩展/,
            skillsLink: "在资源库安装或删除",
            mcpLink: "在资源库添加或重连",
            broken: "在资源库查看 broken 的连接：连接失败",
            library: /^资源库/,
            libraryTools: /^工具/,
            usage: "在 Agent 页查看",
            open: "打开 default",
          };
      const world = await createAgentWorld();
      addBrokenMcpServer(world);
      const { app, page } = en ? await openProjectInEnglish(world, { prefs: scenario.prefs }) : await openProject(world, scenario.prefs);
      try {
        await page
          .locator("aside")
          .getByRole("button", { name: /^Agent/ })
          .click();
        const harness = page.locator('[data-harness="default"]');
        await expect(harness).toBeVisible({ timeout: 20_000 });
        await expect(harness.getByRole("tab")).toHaveText(L.tabs);

        // Tools and skills share a tab; the search backend sits with the tools.
        await harness.getByRole("tab", { name: L.tools }).click();
        await expect(harness.locator('[data-row="tools.webSearchBackend"]')).toBeVisible();
        await expect(harness.locator('[data-row="tools:Glob"]').getByRole("switch")).toBeEnabled();
        await expect(harness.getByRole("button", { name: L.skillsLink })).toBeEnabled();
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        if (en) await expectEnglish(page, "the Agent page tools tab");
        await checkLayout(page, page.locator("main"), info);

        // Each server's row says how its connection went and leads to the Library.
        await harness.getByRole("tab", { name: L.extensions }).click();
        await expect(harness.getByRole("button", { name: L.mcpLink })).toBeEnabled();
        await expect(harness.getByRole("button", { name: L.broken })).toBeVisible({ timeout: 30_000 });
        await expect(harness.locator('[data-row="mcpServers:broken"]').getByRole("switch")).toBeEnabled();
        if (en) await expectEnglish(page, "the Agent page extensions tab");
        await checkLayout(page, page.locator("main"), info, "ui-extensions.png");

        // A tool in the Library lists the Agents that use it, each a link back.
        await page.locator("aside").getByRole("button", { name: L.library }).click();
        await page.locator("nav").getByRole("button", { name: L.libraryTools }).click();
        await page.locator('[data-resource="tools:Glob"]').click();
        const menu = page.getByRole("menu");
        await expect(menu.getByText(L.usage, { exact: true })).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: L.open })).toBeEnabled();
        if (en) await expectEnglish(page, "the Library tool menu");
        await checkLayout(page, menu, info, "ui-library-menu.png");
        await checkLayout(page, page.locator("body"), info, "ui-library.png");
        expect(world.fixture.requests).toHaveLength(0);
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.entries) {
      const en = scenario.prefs.language === "en";
      const L = en
        ? {
            interrupt: "Interrupt",
            queue: "Queue message",
            queued: "Queued messages",
            actions: ["Add now", "Send now", "Edit", "Remove"],
            palette: "Command palette",
            search: "Search sessions and commands",
            groups: ["Sessions", "Commands", "Permission mode", "Models", "Settings"],
            texts: ["Answer this first", "Then add the missing tests", "Last, write the commit message and list the entry points that changed"],
            replies: ["Answering slowly.", "Tests added.", "Commit message written."],
          }
        : {
            interrupt: "中断",
            queue: "排队发送",
            queued: "排队的消息",
            actions: ["现在插入", "立即发送", "编辑", "移除"],
            palette: "命令面板",
            search: "搜索会话和命令",
            groups: ["会话", "命令", "权限模式", "模型", "设置"],
            texts: ["先回答这个", "接着把测试也补上", "最后整理一下提交说明，写清楚改了哪些入口"],
            replies: ["慢慢回答。", "测试补上了。", "提交说明写好了。"],
          };
      const world = await createAgentWorld();
      world.fixture.script([
        { kind: "text", text: L.replies[0], delayMs: 5000 },
        { kind: "text", text: L.replies[1] },
        { kind: "text", text: L.replies[2] },
      ]);
      const { app, page } = en ? await openProjectInEnglish(world, { prefs: scenario.prefs }) : await openProject(world, scenario.prefs);
      try {
        if (en) await sendInEnglish(page, L.texts[0]);
        else await send(page, L.texts[0]);
        await expect(page.getByRole("button", { name: L.interrupt })).toBeVisible({ timeout: 20_000 });
        const input = page.getByRole("textbox", { name: en ? "Message" : "消息" });
        await input.fill(L.texts[1]);
        await page.getByRole("button", { name: L.queue }).click();
        await input.fill(L.texts[2]);
        await input.press("Enter");
        const queue = page.getByRole("list", { name: L.queued });
        await expect(queue.getByRole("listitem")).toHaveCount(2);
        for (const name of L.actions) await expect(queue.getByRole("listitem").first().getByRole("button", { name })).toBeEnabled();
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        if (en) await expectEnglish(page, "queued messages");
        await checkLayout(page, page.locator("main"), info);

        // Both go out in order once the running turn ends.
        await expect(page.getByText(L.replies[2])).toBeVisible({ timeout: 30_000 });
        await expect(queue).toHaveCount(0);
        await expect(page.getByRole("button", { name: L.interrupt })).toHaveCount(0, { timeout: 20_000 });
        expect(world.fixture.requests).toHaveLength(3);
        await input.press("ControlOrMeta+k");
        const palette = page.getByRole("dialog", { name: L.palette });
        await expect(palette).toBeVisible();
        await expect(palette.getByRole("combobox", { name: L.search })).toBeFocused();
        for (const group of L.groups) await expect(palette.getByRole("group", { name: group, exact: true })).toBeVisible();
        await expect(palette.getByRole("option", { selected: true })).toHaveCount(1);
        if (en) await expectEnglish(page, "the command palette");
        await checkLayout(page, palette, info, "ui-palette.png");
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.english) {
      const world = await createAgentWorld();
      world.fixture.script([
        { kind: "tool", name: "Write", input: { file_path: join(world.project, "notes.md"), content: "one\ntwo\n" } },
        { kind: "text", text: "Wrote the notes." },
      ]);
      const { app, page } = await openProjectInEnglish(world, { prefs: scenario.prefs });
      try {
        await sendInEnglish(page, "Write some notes.");
        const card = page.getByText("Allow Easy Agent to create");
        await expect(card).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole("button", { name: /^Allow once/ })).toBeEnabled();
        await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeEnabled();
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await expectEnglish(page, "the permission request");
        await checkLayout(page, page.locator("main"), info);
        await page.getByRole("button", { name: /^Allow once/ }).click();
        await expect(page.getByText("Wrote the notes.")).toBeVisible({ timeout: 20_000 });
        await waitForTurnEnd(page);
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "English", exact: true })).toBeVisible();
        await expectEnglish(page, "the General settings");
        await checkLayout(page, page.locator("main"), info, "ui-settings.png");
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    if (scenario.requestView) {
      const world = await createAgentWorld();
      const file = join(world.home, ".easy-agent", "settings.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), harnesses: { lean: {} } }));
      const { app, page } = await openProject(world, scenario.prefs);
      try {
        await replayRequests(app, { context: CONTEXT_FIXTURE, comparison: COMPARISON_FIXTURE });
        if (scenario.requestView === "context") {
          world.fixture.script([{ kind: "text", text: "收到。" }]);
          await send(page, "检查这个项目");
          await expect(page.getByText("收到。")).toBeVisible({ timeout: 20_000 });
          await page.getByRole("button", { name: "详情面板", exact: true }).click();
          await page.getByRole("tab", { name: "上下文" }).click();
        } else {
          await page
            .locator("aside")
            .getByRole("button", { name: /^Agent/ })
            .click();
          await page.getByRole("button", { name: "请求对比", exact: true }).click();
        }
        const target = await prepareRequestView(page, scenario.requestView);
        if (scenario.requestView === "context") {
          await expect(target.getByText("最近实际请求", { exact: true })).toBeVisible();
          await expect(target.locator('[data-component="skill:user:review"]')).toContainText("来源：全局");
          await expect(target.locator('[data-metric="缓存读取"]')).toContainText("1,000");
        } else {
          await expect(target.locator('[data-diff-component="prompt_section:identity"]')).toContainText("You are a concise reviewer.");
          await expect(target.locator('[data-diff-component="tool:Bash"]')).toContainText("移除");
          await expect(target.getByText("全部 token 均为估算")).toBeVisible();
          expect(world.fixture.requests).toHaveLength(0);
        }
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
        await checkLayout(page, target, info);
      } finally {
        await app.close();
        await world.fixture.close();
      }
      return;
    }
    const { app, page } = await launchApp({ prefs: scenario.prefs });
    try {
      const english = scenario.prefs.language === "en";
      await expect(page.getByRole("heading", { name: english ? "Welcome to Easy Agent" : "欢迎使用 Easy Agent" })).toBeVisible();
      await expect(page.getByRole("button", { name: english ? /^Open folder/ : /^打开文件夹/ })).toBeVisible();
      if (english) await expectEnglish(page, "the first-run screen");
      await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${scenario.prefs.theme}\\b`));
      if (scenario.prefs.accent) await expect(page.locator("html")).toHaveAttribute("data-accent", scenario.prefs.accent);
      if (scenario.prefs.sidebarOpen === false) await expect(page.locator("aside")).toHaveCount(0);
      else await expect(page.locator("aside")).toBeVisible();
      await checkLayout(page, page.locator("main"), info);
    } finally {
      await app.close();
    }
  });
}
