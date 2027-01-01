import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createAgentWorld, openProject, send, trustKey, type AgentWorld } from "../helpers/agent";
import { measure } from "../helpers/interactionMetrics";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
  unlinkSync(join(world.project, "README.md"));
  writeFileSync(
    join(world.home, ".easy-agent", "state.json"),
    JSON.stringify({ version: 1, prefs: {}, projects: { [trustKey(world.project)]: { trusted: true } } }),
  );
});
test.afterEach(async () => world.fixture.close());

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const shell = (command: string) => ({ kind: "tool" as const, name: "Bash", input: { command } });
const text = (reply: string) => ({ kind: "text" as const, text: reply });
async function auto(page: Page) {
  await button(page, "询问").click();
  await page.getByRole("menuitem", { name: /^自动/ }).click();
  await expect(button(page, "自动")).toBeVisible();
}

for (const mode of ["default", "auto"] as const) {
  test(`${mode} remembers an equivalent continued command only until revoked`, async () => {
    const calls = [shell(`touch${String.fromCharCode(92, 10)} allowed.txt`), shell("touch allowed.txt")];
    const fallback = { kind: "error" as const, status: 400, message: "unsupported tool choice" };
    world.fixture.script([calls[0]!, ...(mode === "auto" ? [fallback] : []), calls[1]!, text("两次操作结束。"), shell("touch allowed.txt"), text("已拒绝。")]);
    const { app, page } = await openProject(world);
    try {
      if (mode === "auto") await auto(page);
      const clock = await measure(page, world.fixture, "两次操作结束。");
      await send(page, "对同一文件执行两次命令");
      const remember = button(page, "本会话允许");
      await clock.visible(remember);
      const card = page.locator("[data-request-card]");
      await expect(card).toContainText(world.project);
      await expect(card).toContainText("touch allowed.txt");
      await expect(page.locator("[data-command]")).toContainText("等待批准");
      await expect(page.locator("[data-command]")).not.toContainText("正在运行");
      await remember.click();
      await expect(page.getByText("两次操作结束。")).toBeVisible({ timeout: 15000 });
      expect(existsSync(join(world.project, "allowed.txt"))).toBe(true);
      const row = await clock.finish(`${mode}-grant`);
      expect(row).toMatchObject({ main: 3, reviews: mode === "auto" ? 1 : 0, bash: 2, repeated: 1, errors: 0, prompts: 1, decisions: 1, turn: "completed" });
      expect(row.dispatchMs).not.toBeNull();
      expect(row.dispatchMs!).toBeGreaterThanOrEqual(row.decisionMs!);
      expect(row.replyMs).not.toBeNull();
      expect(row).toMatchObject({ automaticCalls: 1, approvalClicks: 1, questionReplies: 0 });
      expect(row.deliveryMs).not.toBeNull();
      await button(page, mode === "auto" ? "自动审核已暂停" : "询问").click();
      await page.getByRole("menuitem", { name: /本会话授权/ }).click();
      await expect(page.getByRole("dialog")).toContainText("touch allowed.txt");
      await button(page, "撤销授权").click();
      await expect(page.getByText("本会话没有保留的授权")).toBeVisible();
      await button(page, "完成").click();
      unlinkSync(join(world.project, "allowed.txt"));
      const followUp = await measure(page, world.fixture, "已拒绝。");
      await send(page, "再来一次");
      await expect(remember).toBeVisible();
      const deny = button(page, "拒绝");
      await followUp.visible(deny);
      await deny.click();
      await expect(page.getByText("已拒绝。", { exact: true })).toBeVisible();
      expect(existsSync(join(world.project, "allowed.txt"))).toBe(false);
      expect(JSON.stringify(world.fixture.requests.at(-1)?.messages)).toContain("两次操作结束。");
      expect(await followUp.finish(`${mode}-revoked`)).toMatchObject({ prompts: 1, approvalClicks: 1, automaticCalls: 0, dispatchMs: null });
    } finally {
      await app.close();
    }
  });
}

test("a compound command cannot be remembered and a trailing zero does not certify success", async () => {
  world.fixture.script([shell("false; echo success"), text("第一步失败，目标尚未验证。")]);
  const { app, page } = await openProject(world);
  try {
    const clock = await measure(page, world.fixture, "第一步失败，目标尚未验证。");
    await send(page, "执行复合命令并检查是否成功");
    const once = button(page, "允许一次");
    await clock.visible(once);
    await expect(button(page, "本会话允许")).toHaveCount(0);
    await once.focus();
    await page.keyboard.press("2");
    await expect(once).toBeVisible();
    await once.click();
    await expect(page.getByText("第一步失败，目标尚未验证。")).toBeVisible();
    // The warning belongs to the tool definition. A clean shell result reports only what the process returned.
    expect(world.fixture.requests[0]?.body.tools).toContainEqual(
      expect.objectContaining({
        name: "Bash",
        description: expect.stringContaining("Exit 0 can mask earlier failures. Check the requested outcome."),
      }),
    );
    expect(world.fixture.requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", content: expect.stringMatching(/Exit code: 0\n\nSTDOUT:\nsuccess\r?\n?$/) }],
    });
    expect(await clock.finish("partial")).toMatchObject({ main: 2, bash: 1, prompts: 1, calls: 1 });
  } finally {
    await app.close();
  }
});
