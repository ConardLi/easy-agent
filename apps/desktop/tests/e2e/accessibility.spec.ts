import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, openProject, send, sessionRow } from "../helpers/agent";
import { launchApp } from "../helpers/app";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

/** Serious and critical WCAG A/AA violations on the page as it is, one line each. */
async function violations(page: Page, screen: string): Promise<string[]> {
  // Let entrance animations finish; half-faded text reads as low contrast. Looping ones (spinners) never do.
  await page.waitForTimeout(200);
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Number.POSITIVE_INFINITY),
  );
  const { violations } = await new AxeBuilder({ page })
    // Electron cannot open the extra page axe uses by default; run in this one.
    .setLegacyMode()
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  return violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .flatMap((v) => v.nodes.map((n) => `${screen} · ${v.id} · ${n.target.join(" ")} · ${n.failureSummary?.split("\n")[1]?.trim() ?? ""}`));
}

test("the first-run screen has no serious accessibility violations", async () => {
  const { app, page } = await launchApp({ prefs: { theme: "dark" } });
  try {
    const found = await violations(page, "first run");
    expect(found, found.join("\n")).toEqual([]);
  } finally {
    await app.close();
  }
});

test("the main screens have no serious accessibility violations, in both themes", async () => {
  test.setTimeout(120_000);
  for (const theme of ["dark", "light"] as const) {
    const world2 = theme === "dark" ? world : await createAgentWorld();
    const { app, page } = await openProject(world2, { theme });
    const found: string[] = [];
    try {
      found.push(...(await violations(page, `${theme} new session`)));
      world2.fixture.script([
        { kind: "tool", name: "Read", input: { file_path: join(world2.project, "README.md") } },
        { kind: "text", text: "读完了。\n\n```ts\nconst a = 1;\n```" },
      ]);
      await send(page, "读一下 README");
      await expect(page.getByText("读完了。")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });
      found.push(...(await violations(page, `${theme} conversation`)));
      await page.getByRole("button", { name: "详情面板", exact: true }).click();
      for (const tab of ["改动", "任务", "上下文", "时间线", "后台"]) {
        await page.getByRole("tab", { name: tab, exact: true }).click();
        found.push(...(await violations(page, `${theme} panel ${tab}`)));
      }
      await page.getByRole("button", { name: "设置", exact: true }).click();
      found.push(...(await violations(page, `${theme} settings`)));
      for (const section of ["模型", "权限", "沙箱"]) {
        await page.getByRole("button", { name: section, exact: true }).click();
        found.push(...(await violations(page, `${theme} settings ${section}`)));
      }
      await page.getByRole("button", { name: "返回对话", exact: true }).click();
      await page.getByRole("button", { name: /^资源库/ }).click();
      found.push(...(await violations(page, `${theme} customize`)));
      await expect(page.getByRole("heading", { name: "资源库", exact: true })).toBeVisible({ timeout: 20_000 });
      await page.locator("nav").getByRole("button", { name: /^MCP/ }).click();
      await page.getByRole("button", { name: "添加服务器" }).click();
      found.push(...(await violations(page, `${theme} dialog`)));
      await page.keyboard.press("Escape");
    } finally {
      await app.close();
      if (world2 !== world) await world2.fixture.close();
    }
    expect(found, found.join("\n")).toEqual([]);
  }
});

/** Role and name of the focused element, and whether something on screen marks it. */
function focused(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return { name: "", ring: false };
    const name = (el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.textContent ?? "").trim().replace(/\s+/g, " ");
    // The element's own outline, its stretched overlay's outline, or the ring the composer draws around its text box.
    const marks = (style: CSSStyleDeclaration) => (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none";
    const ring = marks(getComputedStyle(el)) || marks(getComputedStyle(el, "::after")) || !!el.closest('[data-composer="focused"]');
    return { name: `${el.getAttribute("role") ?? el.tagName.toLowerCase()} ${name}`.slice(0, 60), ring };
  });
}

test("the keyboard reaches the sidebar, the composer, menus and dialogs, and focus is always visible", async () => {
  test.setTimeout(90_000);
  const { app, page } = await openProject(world, { theme: "dark" });
  try {
    world.fixture.script([{ kind: "text", text: "好的。" }]);
    await send(page, "你好");
    await expect(page.getByText("好的。")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });

    // Tab through the whole window once: every stop shows a focus ring.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const stops: string[] = [];
    const unmarked: string[] = [];
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Tab");
      const f = await focused(page);
      if (!f.name) continue;
      if (stops.includes(f.name)) break;
      stops.push(f.name);
      if (!f.ring) unmarked.push(f.name);
    }
    const reached = (pattern: RegExp) => stops.some((s) => pattern.test(s));
    for (const stop of [/^button 新建会话/, /^button 资源库/, /^button 你好/, /^button 设置$/, /^textarea /, /^button 选择模型：/, /^button 思考强度：/]) {
      expect(reached(stop), `${stop} in ${stops.join(" | ")}`).toBe(true);
    }
    expect(unmarked, "focus stops without a visible ring").toEqual([]);

    // Sidebar: the session's 更多 button appears once the row has focus, and its menu runs on the keyboard.
    await sessionRow(page, "你好").focus();
    await page.keyboard.press("Tab");
    const more = page.locator("nav").getByRole("button", { name: "更多" });
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem").nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(more).toBeFocused();

    // Composer: the pickers open from the keyboard and give focus back.
    const picker = page.getByRole("button", { name: /^思考强度：/ });
    await picker.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(picker).toBeFocused();

    // Dialogs keep focus inside until they close, then hand it back.
    await page.getByRole("button", { name: /^资源库/ }).click();
    await page.locator("nav").getByRole("button", { name: /^MCP/ }).click();
    const add = page.getByRole("button", { name: "添加服务器" });
    await add.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
      expect((await focused(page)).ring).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(add).toBeFocused();
  } finally {
    await app.close();
  }
});

test("with reduced motion, menus and dialogs appear without animating", async () => {
  const { app, page } = await openProject(world, { theme: "dark" });
  try {
    const duration = async () => {
      await page.getByRole("button", { name: /^思考强度：/ }).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      const value = await menu.evaluate((m) => Number.parseFloat(getComputedStyle(m).animationDuration));
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      return value;
    };
    expect(await duration()).toBeGreaterThan(0.05);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await duration()).toBeLessThan(0.001);
  } finally {
    await app.close();
  }
});
