import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send } from "../helpers/agent";
import { addBrokenMcpServer, missingAgent, openWithoutWaiting, removeApiKey, smallContext } from "../helpers/states";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

const HERO = "在 demo-project 里想做点什么？";

test("an Agent process that cannot start says why, leads to its settings, and starts once fixed", async () => {
  const { app, page } = await openWithoutWaiting(world, { theme: "dark", ...missingAgent(world) });
  try {
    const banner = page.getByRole("alert").filter({ hasText: "Agent 进程没能启动。" });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(banner).toContainText("ENOENT");
    // It is not retried in a loop: the same command would fail the same way.
    await expect(page.getByText("正在重新启动")).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "消息" })).toHaveAttribute("placeholder", "Agent 进程已停止");
    await banner.getByRole("button", { name: "进程设置" }).click();
    await page.getByRole("button", { name: "内置", exact: true }).click();
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await banner.getByRole("button", { name: "重新启动" }).click();
    await expect(page.getByPlaceholder(HERO)).toBeVisible({ timeout: 20_000 });
    await expect(banner).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("the app quits while its Agent process could not start", async () => {
  const { app, page } = await openWithoutWaiting(world, { theme: "dark", ...missingAgent(world) });
  await expect(page.getByRole("alert").filter({ hasText: "Agent 进程没能启动。" })).toBeVisible({ timeout: 20_000 });
  const exited = new Promise<number | null>((resolve) => app.process().once("exit", (code) => resolve(code)));
  await app.close();
  expect(await exited).toBe(0);
});

test("a profile without an API Key is reported before sending and the turn fails without reaching the model", async () => {
  removeApiKey(world);
  const { app, page } = await openProject(world);
  try {
    const banner = page.getByRole("status").filter({ hasText: "模型「fixture-model」还没有 API Key" });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await send(page, "检查这个项目");
    await expect(page.getByText("模型连接配置有问题，请求没有发出")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/models\.fixture-model\.apiKey/)).toBeVisible();
    expect(world.fixture.requests).toHaveLength(0);
    await page.getByRole("button", { name: "去设置模型" }).click();
    await expect(page.getByRole("heading", { name: "默认模型", exact: true })).toBeVisible();
  } finally {
    await app.close();
  }
});

test("no model at all is reported on the new-session page", async () => {
  writeFileSync(join(world.home, ".easy-agent", "settings.json"), "{}");
  const { app, page } = await openProject(world);
  try {
    await expect(page.getByRole("status").filter({ hasText: "还没有可用的模型。添加模型和 API Key 后才能开始对话。" })).toBeVisible({ timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("an MCP server that fails to connect is reported with its error, can be retried, and dismissed", async () => {
  addBrokenMcpServer(world);
  const { app, page } = await openProject(world);
  try {
    const banner = page.getByRole("status").filter({ hasText: "MCP 服务器 broken 连接失败" });
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText("no-such-mcp-server");
    await banner.getByRole("button", { name: "重新连接" }).click();
    // The toast with the Agent's answer; the banner's own text starts with "MCP 服务器".
    await expect(page.getByText(/^broken (?:连接失败|还没有连上)/)).toBeVisible({ timeout: 20_000 });
    await banner.getByRole("button", { name: "忽略" }).click();
    await expect(banner).toHaveCount(0);
    // The details panel still lists it.
    world.fixture.script([{ kind: "text", text: "好的。" }]);
    await send(page, "你好");
    await expect(page.getByText("好的。")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "详情面板", exact: true }).click();
    await page.getByRole("tab", { name: "后台", exact: true }).click();
    await expect(page.getByLabel("详情面板").getByText("连接失败")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("throttled requests show one retry notice, and running out of retries says the request failed", async () => {
  const { app, page } = await openWithoutWaiting(world, { theme: "dark" }, { ...world.env, EASY_AGENT_MAX_RETRIES: "2" });
  try {
    await expect(page.getByPlaceholder(HERO)).toBeVisible({ timeout: 20_000 });
    world.fixture.script([
      { kind: "error", status: 429, message: "slow down" },
      { kind: "error", status: 429, message: "slow down" },
      { kind: "text", text: "重试后成功。", delayMs: 1100 },
    ]);
    await send(page, "你好");
    await expect(page.locator("[data-turn-progress] [role=status]")).toHaveText("请求被限流，正在重试（第 2/2 次）", { timeout: 10_000 });
    await expect(page.getByText(/正在重试/)).toHaveCount(1);
    await expect(page.getByText("重试后成功。")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/正在重试/)).toHaveCount(0);
    await expect(page.getByText("限流重试（第 2/2 次）")).toBeVisible();
    await expect(page.getByText(/限流重试/)).toHaveCount(1);
    world.fixture.script([
      { kind: "error", status: 500, message: "boom" },
      { kind: "error", status: 500, message: "boom" },
      { kind: "error", status: 500, message: "boom" },
    ]);
    await send(page, "再试一次");
    await expect(page.getByText("模型请求失败")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/正在重试/)).toHaveCount(0);
    await expect(page.getByText("请求失败重试（第 2/2 次）")).toBeVisible();
    expect(world.fixture.requests).toHaveLength(6);
  } finally {
    await app.close();
  }
});

test("a full context stops the turn and offers compaction, which runs from the notice", async () => {
  const env = smallContext(world);
  const { app, page } = await openWithoutWaiting(world, { theme: "dark" }, env);
  try {
    await expect(page.getByPlaceholder(HERO)).toBeVisible({ timeout: 20_000 });
    world.fixture.script([
      { kind: "tool", name: "Read", input: { file_path: join(world.project, "README.md") } },
      { kind: "text", text: "不应该到这里。" },
    ]);
    await send(page, "读一下 README");
    const notice = page.getByRole("alert").filter({ hasText: "上下文已满，这一轮停下了" });
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(notice).toContainText(/估算 \d+ tokens，上限 \d+（窗口 4000）/);
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });
    expect(world.fixture.requests).toHaveLength(1);
    world.fixture.script([{ kind: "text", text: "<analysis>略</analysis>\n<summary>读过 README。</summary>", delayMs: 1500 }]);
    await notice.getByRole("button", { name: "压缩上下文" }).click();
    await expect(page.getByText("正在压缩上下文")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("上下文已压缩", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/\[CompactBoundary\]|compacted_tool_ids=/)).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("an untrusted workspace lists what it ignores, and trusting it for this run clears the banner", async () => {
  mkdirSync(join(world.project, ".easy-agent"), { recursive: true });
  // Project environment variables only apply in a trusted workspace.
  writeFileSync(join(world.project, ".easy-agent", "settings.json"), JSON.stringify({ env: { DEMO_FLAG: "1" } }));
  const { app, page } = await openProject(world);
  try {
    const banner = page.getByRole("status").filter({ hasText: "这个工作区还没有被信任。" });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(banner).toContainText("environment variables");
    await banner.getByRole("button", { name: "仅本次" }).click();
    await expect(banner).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await app.close();
  }
});

test("empty states: a workspace without sessions and the details panel of a fresh session", async () => {
  const { app, page } = await openProject(world);
  try {
    await expect(page.locator("nav").getByText("这个工作区还没有会话")).toBeVisible();
    world.fixture.script([{ kind: "text", text: "你好。" }]);
    await send(page, "你好");
    await expect(page.getByText("你好。", { exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "详情面板", exact: true }).click();
    const panel = page.getByLabel("详情面板");
    await expect(panel.getByText("还没有文件改动")).toBeVisible();
    await page.getByRole("tab", { name: "任务", exact: true }).click();
    await expect(panel.getByText("没有任务清单")).toBeVisible();
    await page.getByRole("tab", { name: "后台", exact: true }).click();
    await expect(panel.getByText("让 Agent 在后台跑长任务时，进度会显示在这里，完成后自动唤醒会话。")).toBeVisible();
    const mcp = panel.getByRole("region", { name: "MCP 服务器" });
    await expect(mcp.getByText("没有连接")).toBeVisible();
    await expect(mcp.getByRole("button", { name: "在资源库查看" })).toBeVisible();
  } finally {
    await app.close();
  }
});
