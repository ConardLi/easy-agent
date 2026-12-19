import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject as open, send, trustKey } from "../helpers/agent";
import { answerFolderDialog } from "../helpers/app";

let world: AgentWorld;
const openProject = () => open(world);
/** A JSON file, or {} until it exists. */
const readJson = (path: string): Record<string, unknown> => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
const userSettings = () => readJson(join(world.home, ".easy-agent", "settings.json"));

/** Persist screenshots even with the list reporter, which keeps buffer attachments only in memory. */
async function captureResource(page: Page, name: string): Promise<void> {
  const path = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path, animations: "disabled" });
  await test.info().attach(name, { path, contentType: "image/png" });
}

test.beforeEach(async () => {
  world = await createAgentWorld();
  mkdirSync(join(world.project, ".easy-agent", "skills", "review"), { recursive: true });
  writeFileSync(
    join(world.project, ".easy-agent", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Review the change before committing\n---\n\nRead the diff.\n",
  );
  writeFileSync(join(world.project, "AGENTS.md"), "# Rules\nUse pnpm for every command.\n");
});

test.afterEach(async () => {
  await world.fixture.close();
});

async function openCustomize(page: Page, tab?: string): Promise<void> {
  await page.getByRole("button", { name: /^资源库/ }).click();
  await expect(page.getByRole("heading", { name: "资源库", exact: true })).toBeVisible({ timeout: 20_000 });
  if (tab)
    await page
      .locator("nav")
      .getByRole("button", { name: new RegExp(`^${tab}`) })
      .click();
}

/** Trust the project before the app starts, so its `.mcp.json` and project settings apply. */
function trustProject(): void {
  writeFileSync(
    join(world.home, ".easy-agent", "state.json"),
    JSON.stringify({ version: 1, prefs: {}, projects: { [trustKey(world.project)]: { trusted: true } } }),
  );
}

/** A stdio MCP server with one read-only `echo` tool. */
function writeEchoServer(): string {
  const path = join(world.home, "echo-server.mjs");
  const module = (specifier: string) => JSON.stringify(import.meta.resolve(`@modelcontextprotocol/sdk/${specifier}`));
  writeFileSync(
    path,
    `
import { Server } from ${module("server/index.js")};
import { StdioServerTransport } from ${module("server/stdio.js")};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${module("types.js")};
const server = new Server({ name: "echo", version: "0.0.1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "echo", description: "Echo the message.", inputSchema: { type: "object", properties: { message: { type: "string" } } }, annotations: { readOnlyHint: true } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => ({ content: [{ type: "text", text: String(request.params.arguments?.message ?? "") }] }));
await server.connect(new StdioServerTransport());
`,
  );
  return path;
}

test("skills come from the Agent, and an uploaded skill is offered after the reload", async () => {
  const source = join(world.home, "downloads", "pdf");
  mkdirSync(join(source, "scripts"), { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: pdf\ndescription: Merge PDF files\n---\n\nUse scripts/merge.py.\n");
  writeFileSync(join(source, "scripts", "merge.py"), "print('merged')\n");
  const { app, page } = await openProject();
  try {
    await openCustomize(page);
    await expect(page.getByText("/review", { exact: true })).toBeVisible();
    await page.getByText("/review", { exact: true }).click();
    await expect(page.getByText("Read the diff.")).toBeVisible();
    await page.getByRole("button", { name: "关闭" }).click();

    await answerFolderDialog(app, source);
    await page.getByRole("button", { name: "上传技能" }).click();
    await page.getByRole("button", { name: "选择文件夹" }).click();
    await expect(page.getByText("找到 SKILL.md，共 2 个文件")).toBeVisible();
    await page.getByRole("button", { name: "安装", exact: true }).click();
    await expect(page.locator("main").getByText("/pdf", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    expect(readFileSync(join(world.project, ".easy-agent", "skills", "pdf", "scripts", "merge.py"), "utf8")).toBe("print('merged')\n");

    await page.getByRole("button", { name: "返回对话" }).click();
    await page.getByRole("textbox", { name: "消息" }).fill("/pd");
    const menu = page.getByRole("listbox", { name: "技能与命令" });
    await expect(menu.getByRole("option", { name: /\/pdf/ })).toBeVisible();
    await expect(menu.getByRole("option", { name: /\/pdf/ })).toContainText("项目");
  } finally {
    await app.close();
  }
});

test("an installed skill is assigned to one Agent and absent from the other Agent's slash menu", async () => {
  const testInfo = test.info();
  writeFileSync(
    join(world.home, ".easy-agent", "settings.json"),
    JSON.stringify({
      harnesses: { default: { skills: { include: [] } }, writer: { skills: { include: [] } } },
    }),
  );
  const source = join(world.home, "downloads", "notes");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: notes\ndescription: Draft notes\n---\n\nWrite release notes.\n");
  const { app, page } = await openProject();
  await app.context().tracing.start({ screenshots: true, snapshots: true });
  try {
    const usage = page.locator('[data-resource="skills:notes"]');
    const input = page.getByRole("textbox", { name: "消息" });
    await test.step("install notes into the library", async () => {
      await openCustomize(page);
      await answerFolderDialog(app, source);
      await page.getByRole("button", { name: "上传技能" }).click();
      await page.getByRole("button", { name: "选择文件夹" }).click();
      await page.getByRole("button", { name: "安装", exact: true }).click();
      await expect(usage).toContainText("0 个 Agent", { timeout: 20_000 });
      // Installation opens the skill details over the row's Agent picker.
      await page.getByRole("button", { name: "关闭", exact: true }).click();
    });
    await test.step("assign notes only to writer", async () => {
      await usage.click();
      await page.getByRole("menuitemcheckbox", { name: /^writer/ }).click();
      await expect(usage).toContainText("writer");
      expect((userSettings().harnesses as Record<string, unknown>).default).toEqual({ skills: { include: [] } });
      await captureResource(page, "resource-agent-picker");
      await page.keyboard.press("Escape");
      await captureResource(page, "resource-library");
    });
    await test.step("only writer offers notes in its slash menu", async () => {
      await page.getByRole("button", { name: "返回对话" }).click();
      await input.fill("/not");
      await expect(page.getByRole("option", { name: /\/notes/ })).toHaveCount(0);
      await input.fill("");
      await page.getByRole("button", { name: /^Agent：/ }).click();
      await page.getByRole("menuitem", { name: /^writer/ }).click();
      await input.fill("/not");
      await expect(page.getByRole("option", { name: /\/notes/ })).toBeVisible();
      await input.fill("");
    });
    await test.step("removing notes also removes writer's slash entry", async () => {
      await openCustomize(page);
      await usage.click();
      await page.getByRole("menuitemcheckbox", { name: /^writer/ }).click();
      await expect(usage).toContainText("0 个 Agent");
      await page.keyboard.press("Escape");
      await page.locator("nav").getByRole("button", { name: /^工具/ }).click();
      await expect(page.locator('[data-resource="tools:Read"]')).toBeVisible();
      await captureResource(page, "resource-tools");
      await page.getByRole("button", { name: "返回对话" }).click();
      await input.fill("/not");
      await expect(page.getByRole("option", { name: /\/notes/ })).toHaveCount(0);
    });
  } finally {
    await app.context().tracing.stop({ path: testInfo.outputPath("resource-assignment-trace.zip") });
    await app.close();
  }
});

test("a rule file is edited and excluded from the rules page", async () => {
  const { app, page } = await openProject();
  try {
    await openCustomize(page, "规则");
    await page.getByRole("button", { name: /AGENTS\.md\s*项目/ }).click();
    const editor = page.getByRole("textbox", { name: "规则内容" });
    await expect(editor).toHaveValue("# Rules\nUse pnpm for every command.\n");
    await editor.fill("# Rules\nUse npm.\n");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => readFileSync(join(world.project, "AGENTS.md"), "utf8")).toBe("# Rules\nUse npm.\n");

    await page.locator("aside").getByRole("switch").click();
    await expect.poll(() => userSettings().agentMdExcludes).toEqual([join(world.project, "AGENTS.md")]);
    await expect(page.getByText("已排除", { exact: true }).first()).toBeVisible();
    await page.getByRole("button", { name: "关闭", exact: true }).click();
    await captureResource(page, "resource-rules");
  } finally {
    await app.close();
  }
});

test("a .mcp.json server is approved, connects, and shows in the details panel", async () => {
  trustProject();
  writeFileSync(join(world.project, ".mcp.json"), JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [writeEchoServer()] } } }));
  world.fixture.script([{ kind: "text", text: "好的。" }]);
  const { app, page } = await openProject();
  try {
    await openCustomize(page, "MCP");
    await expect(page.getByText("项目的 .mcp.json 声明了 1 个服务器，还没有启动。")).toBeVisible();
    await page.getByRole("button", { name: "批准", exact: true }).click();
    await expect(page.getByText("已连接", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    expect(readJson(join(world.project, ".easy-agent", "settings.local.json"))).toEqual({ enabledMcpjsonServers: ["echo"] });
    await captureResource(page, "resource-mcp");

    await page.getByRole("button", { name: "返回对话" }).click();
    await send(page, "你好");
    await expect(page.getByText("好的。")).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press("ControlOrMeta+j");
    await page.getByRole("tab", { name: "后台" }).click();
    // The details panel sums the connections up; the server's tools are in the Library.
    const mcp = page.getByLabel("详情面板").getByRole("region", { name: "MCP 服务器" });
    await expect(mcp.getByText("1 个已连接")).toBeVisible();
    await mcp.getByRole("button", { name: "在资源库查看" }).click();
    await expect(page.getByRole("heading", { name: "资源库", exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("heading", { name: /^MCP 服务器/ })).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a global MCP server is added and connects after the Agent restarts", async () => {
  const server = writeEchoServer();
  const { app, page } = await openProject();
  try {
    await openCustomize(page, "MCP");
    await page.getByRole("button", { name: "添加服务器" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("例如 github").fill("echo");
    await dialog.getByPlaceholder("npx -y @modelcontextprotocol/server-github").fill(`"${process.execPath}" "${server}"`);
    await dialog.getByRole("button", { name: "添加并连接" }).click();
    await expect.poll(() => (userSettings().mcpServers as Record<string, unknown> | undefined)?.echo).toEqual({ command: process.execPath, args: [server] });
    await expect(page.getByText("已连接", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  } finally {
    await app.close();
  }
});

test("a plugin is installed from a marketplace after its preview, then disabled and uninstalled", async () => {
  const market = join(world.home, "market");
  const kit = join(market, "plugins", "kit");
  const put = (file: string, content: string) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  };
  put(
    join(market, ".easy-agent-plugin", "marketplace.json"),
    JSON.stringify({ name: "e2emp", plugins: [{ name: "kit", source: "./plugins/kit", description: "Team kit" }] }),
  );
  put(join(kit, ".easy-agent-plugin", "plugin.json"), JSON.stringify({ name: "kit", version: "1.2.0", description: "Team kit" }));
  put(join(kit, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Draft release notes\n---\n\nWrite notes.\n");
  put(join(kit, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  const enabledPlugins = () => userSettings().enabledPlugins as Record<string, boolean> | undefined;

  const { app, page } = await openProject();
  try {
    await openCustomize(page, "插件");
    await page.getByRole("button", { name: "插件市场" }).click();
    await page.getByRole("button", { name: "添加市场" }).click();
    await page.getByRole("dialog").getByPlaceholder("acme/agent-plugins").fill(market);
    await page.getByRole("dialog").getByRole("button", { name: "添加", exact: true }).click();
    await expect(page.getByText("Team kit", { exact: true })).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "安装", exact: true }).click();
    await page.getByRole("menuitem", { name: /^全局/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("这个插件会在你的电脑上运行程序")).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText("/kit:notes", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "安装到全局" }).click();
    await expect.poll(enabledPlugins).toEqual({ "kit@e2emp": true });

    await page.getByRole("button", { name: /^已安装 \d+$/ }).click();
    await expect(page.getByText("由全局设置")).toBeVisible();
    await captureResource(page, "resource-plugins");
    await page.getByRole("button", { name: "返回对话" }).click();
    await page.getByRole("textbox", { name: "消息" }).fill("/kit");
    await expect(page.getByRole("listbox", { name: "技能与命令" }).getByRole("option", { name: /\/kit:notes/ })).toContainText("插件 kit");

    await openCustomize(page, "插件");
    await page.locator("main").getByRole("switch").click();
    await expect.poll(enabledPlugins).toEqual({ "kit@e2emp": false });

    await page.getByText("1.2.0 · e2emp").click();
    await page.getByRole("button", { name: "卸载", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "卸载", exact: true }).click();
    await expect(page.getByText("还没有安装插件，到「插件市场」里装一个")).toBeVisible({ timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("a hook is added to the chosen settings file", async () => {
  const { app, page } = await openProject();
  try {
    await openCustomize(page, "Hooks");
    await page.getByRole("button", { name: "添加 Hook" }).click();
    await page.getByPlaceholder("npx prettier --write $(jq -r .tool_input.file_path)").fill("echo formatted");
    await page.getByRole("dialog").getByRole("button", { name: /^全局/ }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect
      .poll(() => (userSettings().hooks as Record<string, unknown> | undefined)?.PostToolUse)
      .toEqual([{ matcher: "Edit|Write", hooks: [{ type: "command", command: "echo formatted" }] }]);
    // The file is written before the dialog closes; until then its textarea holds the same text.
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByText("echo formatted", { exact: true })).toBeVisible();
    await captureResource(page, "resource-hooks");
  } finally {
    await app.close();
  }
});

test("the context panel shows recorded sources and links rules to the session Agent", async () => {
  world.fixture.script([{ kind: "text", text: "收到。" }]);
  const { app, page } = await openProject();
  try {
    await send(page, "看一下上下文");
    await expect(page.getByText("收到。")).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press("ControlOrMeta+j");
    await page.getByRole("tab", { name: "上下文" }).click();
    const panel = page.getByLabel("详情面板");
    for (const label of ["系统提示词", "内置工具", "技能", "规则", "对话消息"]) {
      await expect(panel.getByRole("button", { name: new RegExp(`^${label}`) })).toBeVisible({ timeout: 20_000 });
    }
    await expect(panel.getByText("最近实际请求")).toBeVisible();
    await expect(panel.getByText("Token 估算 · 组件按大小计算")).toBeVisible();
    await panel.getByRole("button", { name: /^规则/ }).click();
    await expect(panel.getByText("AGENTS.md", { exact: true })).toBeVisible();
    const rule = panel.locator("[data-component]").filter({ hasText: "AGENTS.md" });
    await rule.getByRole("button", { name: /AGENTS.md/ }).click();
    await expect(rule).toContainText("来源：");
    await rule.getByRole("button", { name: "在 Harness 中配置" }).click();
    // Rule files share the context tab with the setting that loads them; the link lands on the file.
    await expect(page.locator('[data-harness="default"] [data-row^="rules:"]').filter({ hasText: "AGENTS.md" })).toBeFocused();
  } finally {
    await app.close();
  }
});
