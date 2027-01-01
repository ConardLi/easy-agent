import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send } from "../helpers/agent";
import { measure } from "../helpers/interactionMetrics";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

test("progress answers locally, approval cannot start a paused write, and resume executes it once", async () => {
  const file = join(world.project, "phase.txt");
  world.fixture.script([
    { kind: "tool", name: "Write", input: { file_path: file, content: "only once" } },
    { kind: "text", text: "已写入指定文件。", delayMs: 500 },
  ]);
  const { app, page } = await openProject(world);
  try {
    const clock = await measure(page, world.fixture, "已写入指定文件。");
    await send(page, "记录进展到文件");
    const input = page.getByRole("textbox", { name: "消息" });
    const bar = page.locator("[data-turn-progress]");
    const approve = page.getByRole("button", { name: /^允许一次/ });
    await expect(approve).toBeVisible({ timeout: 20_000 });
    await clock.visible(approve);
    await input.fill("进度如何了？");
    await input.press("Enter");
    await expect(bar.locator("[data-progress-detail]")).toContainText("写入文件 phase.txt");
    await expect(bar.getByTitle("Write · 写入文件 phase.txt")).toBeVisible();
    await expect(bar).toContainText("等待批准");
    await expect(input).toHaveValue("");
    expect(world.fixture.requests.length).toBe(1);
    await page.getByRole("button", { name: "暂停任务" }).click();
    await expect(bar).toHaveAttribute("data-turn-progress", "paused");
    await expect(bar.locator("[data-progress-detail]")).toContainText("等待批准");
    await approve.click();
    await expect(approve).toHaveCount(0);
    expect(existsSync(file)).toBe(false);
    expect(world.fixture.requests.length).toBe(1);
    await bar.getByRole("button", { name: "继续任务" }).click();
    await clock.verifyArtifact(() => existsSync(file) && readFileSync(file, "utf8") === "only once");
    await expect(page.getByText("已写入指定文件。")).toBeVisible({ timeout: 20000 });
    await expect(bar).toContainText("已完成 1 步");
    expect(readFileSync(file, "utf8")).toBe("only once");
    expect(world.fixture.requests.length).toBe(2);
    expect(JSON.stringify(world.fixture.requests[1]?.messages)).not.toContain("进度如何了");
    const row = await clock.finish("approval-pause-resume");
    expect(row).toMatchObject({ prompts: 1, approvalClicks: 1, automaticCalls: 0, turn: "completed" });
    expect(row.artifactMs).not.toBeNull();
    expect(row.artifactMs!).toBeGreaterThanOrEqual(row.decisionMs!);
    expect(row.deliveryMs).not.toBeNull();
  } finally {
    await app.close();
  }
});

test("long approvals stay on one line and progress distinguishes a failed check from a pending write", async () => {
  const command = `printf 'node:internal/modules/run_main:123\\nError: preview unavailable\\n' >&2; false # ${"x".repeat(512)}`;
  world.fixture.script([
    { kind: "tool", name: "Bash", input: { command } },
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "preview.txt"), content: "retry" } },
    { kind: "text", text: "重试完成。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "检查文件并保存结果");
    const approve = page.getByRole("button", { name: /^允许一次/ });
    await expect(approve).toBeVisible({ timeout: 20_000 });
    await approve.click();
    await expect(page.locator("[data-command] p")).toContainText("Error: preview unavailable", { timeout: 20_000 });
    const row = page.locator("[data-resolved-request]").filter({ hasText: "已允许一次" });
    await expect(row).toContainText(command);
    const label = row.getByText("已允许一次", { exact: true });
    await expect(label).toBeVisible();
    expect(
      await label.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const parent = el.closest("button")!.getBoundingClientRect();
        return box.top >= parent.top && box.bottom <= parent.bottom && box.height <= parseFloat(getComputedStyle(el).lineHeight) + 1;
      }),
    ).toBe(true);
    const bar = page.locator("[data-turn-progress]");
    await expect(bar).toContainText("近期失败 1 次");
    await expect(bar).not.toContainText("已完成 1 步");
    await bar.getByRole("button", { name: "查看任务进度" }).click();
    const details = bar.locator("[data-progress-detail]");
    await expect(details).toContainText("写入文件 preview.txt");
    await expect(details).toContainText("运行命令 printf");
    await expect(details).toContainText("执行失败");
    await approve.click();
    await expect(page.getByText("重试完成。")).toBeVisible({ timeout: 20_000 });
    await expect(bar).toContainText("已完成 1 步");
    await expect(bar).toContainText("近期失败 1 次");
  } finally {
    await app.close();
  }
});

test("a typed stop cancels a slow turn and returns queued text to the composer", async () => {
  world.fixture.script([{ kind: "text", text: "这条回复不能出现。", delayMs: 8000 }]);
  const { app, page } = await openProject(world);
  try {
    const clock = await measure(page, world.fixture, "这条回复不能出现。");
    await send(page, "开始慢任务");
    const input = page.getByRole("textbox", { name: "消息" });
    await expect(page.getByRole("button", { name: "暂停任务" })).toBeVisible({ timeout: 20000 });
    await expect.poll(() => world.fixture.requests.length).toBe(1);
    await input.fill("写一份摘要");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await input.fill("停下来！");
    await input.press("Enter");
    await expect(page.getByText("已中断", { exact: true })).toBeVisible({ timeout: 20000 });
    await expect(input).toHaveValue("写一份摘要");
    await expect(page.getByText("这条回复不能出现。")).toHaveCount(0);
    expect(world.fixture.requests.length).toBe(1);
    expect(await clock.finish("stop-before-reply")).toMatchObject({ turn: "aborted", firstVisibleMs: null, deliveryMs: null });
  } finally {
    await app.close();
  }
});
