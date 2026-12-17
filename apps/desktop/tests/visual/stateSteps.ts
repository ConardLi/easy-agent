import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator } from "@playwright/test";
import type { Prefs } from "../../src/shared/contract";
import { type AgentWorld, openProject, send } from "../helpers/agent";
import type { LaunchedApp } from "../helpers/app";
import { addBrokenMcpServer, missingAgent, openWithoutWaiting, removeApiKey, smallContext } from "../helpers/states";
import { longConversation, seedTranscript } from "../helpers/transcript";

export type StateName = "agent-failed" | "missing-key" | "mcp-failed" | "retrying" | "context-full" | "untrusted" | "long-session";

const HERO = "在 demo-project 里想做点什么？";

/**
 * Put a fresh world into an error or edge state through real configuration,
 * check what the client shows and which controls are usable, and return the
 * region whose layout the scenario checks.
 */
export async function openState(world: AgentWorld, state: StateName, prefs: Partial<Prefs>): Promise<{ launched: LaunchedApp; target: Locator }> {
  switch (state) {
    case "agent-failed": {
      const launched = await openWithoutWaiting(world, { ...prefs, ...missingAgent(world) });
      const { page } = launched;
      const banner = page.getByRole("alert").filter({ hasText: "Agent 进程没能启动。" });
      await expect(banner).toBeVisible({ timeout: 20_000 });
      await expect(banner).toContainText("ENOENT");
      await expect(banner.getByRole("button", { name: "进程设置" })).toBeEnabled();
      await expect(banner.getByRole("button", { name: "重新启动" })).toBeEnabled();
      await expect(page.getByRole("textbox", { name: "消息" })).toHaveAttribute("placeholder", "Agent 进程已停止");
      return { launched, target: page.locator("main") };
    }
    case "missing-key": {
      removeApiKey(world);
      const launched = await openProject(world, prefs);
      const { page } = launched;
      const banner = page.getByRole("status").filter({ hasText: "模型「fixture-model」还没有 API Key" });
      await expect(banner).toBeVisible({ timeout: 20_000 });
      await expect(banner.getByRole("button", { name: "去设置模型" })).toBeEnabled();
      await send(page, "检查这个项目");
      await expect(page.getByText("模型连接配置有问题，请求没有发出")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });
      expect(world.fixture.requests).toHaveLength(0);
      return { launched, target: page.locator("main") };
    }
    case "mcp-failed": {
      addBrokenMcpServer(world);
      const launched = await openProject(world, prefs);
      const { page } = launched;
      const banner = page.getByRole("status").filter({ hasText: "MCP 服务器 broken 连接失败" });
      await expect(banner).toBeVisible({ timeout: 30_000 });
      await expect(banner).toContainText("no-such-mcp-server");
      for (const name of ["忽略", "重新连接"]) await expect(banner.getByRole("button", { name })).toBeEnabled();
      return { launched, target: page.locator("main") };
    }
    case "retrying": {
      const launched = await openWithoutWaiting(world, prefs, { ...world.env, EASY_AGENT_MAX_RETRIES: "2" });
      const { page } = launched;
      await expect(page.getByPlaceholder(HERO)).toBeVisible({ timeout: 20_000 });
      world.fixture.script([
        { kind: "error", status: 429, message: "slow down" },
        { kind: "text", text: "重试后成功。", delayMs: 3000 },
      ]);
      await send(page, "你好");
      // While the retried request is still out, the turn can be interrupted.
      await expect(page.getByText("请求被限流，正在重试（第 1/2 次）")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("button", { name: "中断" })).toBeEnabled();
      await expect(page.getByText("重试后成功。")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });
      expect(world.fixture.requests).toHaveLength(2);
      return { launched, target: page.locator("main") };
    }
    case "context-full": {
      const launched = await openWithoutWaiting(world, prefs, smallContext(world));
      const { page } = launched;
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
      await expect(notice.getByRole("button", { name: "压缩上下文" })).toBeEnabled();
      await expect(notice.getByRole("button", { name: "清空上下文" })).toBeEnabled();
      return { launched, target: page.locator("main") };
    }
    case "untrusted": {
      mkdirSync(join(world.project, ".easy-agent"), { recursive: true });
      writeFileSync(join(world.project, ".easy-agent", "settings.json"), JSON.stringify({ env: { DEMO_FLAG: "1" } }));
      const launched = await openProject(world, prefs);
      const { page } = launched;
      const banner = page.getByRole("status").filter({ hasText: "这个工作区还没有被信任。" });
      await expect(banner).toBeVisible({ timeout: 20_000 });
      await expect(banner).toContainText("environment variables");
      await expect(banner.getByRole("button", { name: "仅本次" })).toBeEnabled();
      await expect(banner.getByRole("button", { name: "始终信任" })).toBeEnabled();
      return { launched, target: page.locator("main") };
    }
    case "long-session": {
      const seeded = seedTranscript(world, { sessionId: "33333333-3333-4333-8333-333333333333", model: "fixture-model", messages: longConversation(250) });
      const launched = await seeded.launch(prefs);
      const { page } = launched;
      await expect(page.getByText("模块 250 有一处可以简化：")).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => Number(await page.locator("[data-conversation]").getAttribute("data-count"))).toBeGreaterThanOrEqual(1000);
      // It opens at the end, with only the rows near the viewport in the document.
      const scroller = page.locator("[data-conversation-scroller]");
      await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(4);
      expect(await page.locator("[data-message-row]").count()).toBeLessThan(80);
      await expect(page.getByRole("button", { name: "回到最新" })).toHaveCount(0);
      await expect(page.getByRole("textbox", { name: "消息" })).toBeEditable();
      return { launched, target: page.locator("main") };
    }
  }
}
