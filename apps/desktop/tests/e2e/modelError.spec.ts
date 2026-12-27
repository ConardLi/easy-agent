import { expect, test } from "@playwright/test";
import { createAgentWorld, openProject, send } from "../helpers/agent";

test("a long provider failure keeps its title on one line and its raw detail available in a narrow conversation", async ({ baseURL: _baseURL }, info) => {
  const world = await createAgentWorld();
  const { app, page } = await openProject(world, { theme: "light" });
  try {
    await page.setViewportSize({ width: 880, height: 670 });
    const id = `fixture-${"abc123".repeat(200)}`;
    world.fixture.script([{ kind: "error", status: 400, message: `signed or encrypted thinking belongs to another model or origin. Request ID: ${id}` }]);
    await send(page, "测试错误提示");
    const row = page.locator("[data-message-row]").filter({ hasText: "模型请求失败" });
    const title = row.getByText("模型请求失败", { exact: true });
    await expect(title).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0);
    await expect(row.getByRole("alert")).toContainText("HTTP 400");
    await expect(row.getByRole("alert")).toContainText("当前模型无法使用之前的推理记录");
    await expect(row).not.toContainText("fixture-");
    expect(await title.evaluate((el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1)).toBe(true);
    const toggle = row.getByRole("button", { name: "错误详情", exact: true });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("model-error.png"), animations: "disabled" });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const details = row.locator("pre");
    await expect(details).toContainText(id);
    await expect(row.getByRole("button", { name: "复制错误详情" })).toBeEnabled();
    expect(await details.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("model-error-detail.png"), animations: "disabled" });
    await toggle.press("Enter");
    await expect(details).toHaveCount(0);
    expect(world.fixture.requests).toHaveLength(1);
  } finally {
    await app.close();
    await world.fixture.close();
  }
});
