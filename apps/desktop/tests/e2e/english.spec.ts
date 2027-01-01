import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { localeFromSystem } from "../../src/shared/i18n";
import { type AgentWorld, createAgentWorld } from "../helpers/agent";
import { launchApp } from "../helpers/app";
import { chineseOnPage, ENGLISH, expectEnglish, openProjectInEnglish, sendInEnglish, waitForTurnEnd } from "../helpers/english";
import { addBrokenMcpServer, missingAgent, removeApiKey } from "../helpers/states";

/**
 * The English interface: every main screen shows no Chinese apart from the
 * names of languages, and the language follows the system or the setting.
 * Prompts and the model's replies are English too, so any Chinese left on a
 * screen is the app's own text.
 */

let world: AgentWorld;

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

const settingsFile = () => join(world.home, ".easy-agent", "settings.json");
const patchSettings = (patch: Record<string, unknown>) =>
  writeFileSync(settingsFile(), JSON.stringify({ ...JSON.parse(readFileSync(settingsFile(), "utf8")), ...patch }));

const htmlLang = (page: Page) => page.evaluate(() => document.documentElement.lang);
const menuLabels = (app: ElectronApplication) => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map((item) => item.label) ?? []);

async function openSettingsInEnglish(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
}

async function openLibrary(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Library/ }).click();
  await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible({ timeout: 20_000 });
}

/** Open a dialog with `opener`, check it, and close it with Escape. */
async function checkDialog(page: Page, opener: string, where: string): Promise<void> {
  await page.getByRole("button", { name: opener, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expectEnglish(page, where);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

test("an unpinned launch follows the system language, and --lang stands in for it", async () => {
  const unpinned = await launchApp({ lang: null });
  try {
    const system = await unpinned.app.evaluate(({ app }) => app.getPreferredSystemLanguages());
    const locale = localeFromSystem(system);
    await expect.poll(() => htmlLang(unpinned.page)).toBe(locale);
    await expect(unpinned.page.getByRole("heading", { name: locale === "en" ? "Welcome to Easy Agent" : "欢迎使用 Easy Agent" })).toBeVisible();
  } finally {
    await unpinned.app.close();
  }
  const english = await launchApp({ lang: ENGLISH });
  try {
    await expect.poll(() => htmlLang(english.page)).toBe("en");
    await expect(english.page.getByRole("heading", { name: "Welcome to Easy Agent" })).toBeVisible();
    await expectEnglish(english.page, "the first-run screen");
  } finally {
    await english.app.close();
  }
});

test("a conversation in English: tool cards, a permission request, mode changes, and retry and failure notices", async () => {
  test.setTimeout(90_000);
  world.fixture.script([
    { kind: "tool", name: "Read", input: { file_path: join(world.project, "README.md") } },
    { kind: "tool", name: "Write", input: { file_path: join(world.project, "notes.md"), content: "one\ntwo\n" } },
    { kind: "text", text: "Wrote the notes." },
  ]);
  const { app, page } = await openProjectInEnglish(world, { env: { ...world.env, EASY_AGENT_MAX_RETRIES: "2" } });
  try {
    await expectEnglish(page, "the new-session page");

    await sendInEnglish(page, "Read the README and write some notes.");
    await expect(page.getByText("Allow Easy Agent to create")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveAttribute(
      "placeholder",
      "Handle the request above first; a message sent now waits its turn",
    );
    await expectEnglish(page, "a permission request");
    await page.getByRole("button", { name: /^Allow once/ }).click();
    await expect(page.getByText("Allowed once")).toBeVisible();
    await expect(page.getByText("Wrote the notes.")).toBeVisible({ timeout: 20_000 });
    await waitForTurnEnd(page);
    await expectEnglish(page, "a finished turn with tool cards");

    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await expectEnglish(page, "the permission mode menu");
    await page.getByRole("menuitem", { name: /^Plan/ }).click();
    await expect(page.getByText("Switched to Plan mode")).toBeVisible({ timeout: 10_000 });

    world.fixture.script([
      { kind: "error", status: 429, message: "slow down" },
      { kind: "text", text: "Answered after a retry.", delayMs: 1100 },
    ]);
    await sendInEnglish(page, "Say hello.");
    await expect(page.locator("[data-turn-progress] [role=status]")).toHaveText("Rate limited; retrying (1/2)", { timeout: 10_000 });
    await expect(page.getByText("Answered after a retry.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Retry after rate limiting (1/2)")).toBeVisible();
    await expect(page.getByText(/retrying/i)).toHaveCount(0);
    world.fixture.script([
      { kind: "error", status: 500, message: "boom" },
      { kind: "error", status: 500, message: "boom" },
      { kind: "error", status: 500, message: "boom" },
    ]);
    await sendInEnglish(page, "Try once more.");
    await expect(page.getByText("The model request failed")).toBeVisible({ timeout: 30_000 });
    await waitForTurnEnd(page);
    await expectEnglish(page, "the retry and failure notices");

    await page.getByRole("textbox", { name: "Message" }).fill("/");
    await expect(page.getByRole("listbox", { name: "Skills and commands" })).toBeVisible();
    await expectEnglish(page, "the slash command menu");
    await page.keyboard.press("Escape");
    await page.getByRole("textbox", { name: "Message" }).fill("");

    // The notices already in the conversation follow a change of language.
    await openSettingsInEnglish(page);
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect.poll(() => htmlLang(page)).toBe("zh-CN");
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await expect(page.getByText("已切换到计划模式")).toBeVisible();
    await expect(page.getByText("限流重试（第 1/2 次）")).toBeVisible();
    await expect(page.getByText(/正在重试/)).toHaveCount(0);
    await expect(page.getByText("模型请求失败")).toBeVisible();
    await expect(page.getByText("Switched to Plan mode")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("banners in English: an Agent process that cannot start, a missing API key, an untrusted workspace, and a broken MCP server", async () => {
  const stopped = await openProjectInEnglish(world, { prefs: { theme: "dark", ...missingAgent(world) }, wait: false });
  try {
    await expect(stopped.page.getByRole("alert").filter({ hasText: "The Agent process failed to start." })).toBeVisible({ timeout: 20_000 });
    await expect(stopped.page.getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", "The Agent process has stopped");
    await expectEnglish(stopped.page, "the stopped-process banner");
  } finally {
    await stopped.app.close();
  }

  removeApiKey(world);
  addBrokenMcpServer(world);
  // Project environment variables only apply in a trusted workspace, so the untrusted banner lists them.
  writeFileSync(join(world.project, ".easy-agent", "settings.json"), JSON.stringify({ env: { DEMO_FLAG: "1" } }));
  const { app, page } = await openProjectInEnglish(world, { wait: false });
  try {
    await expect(page.getByRole("status").filter({ hasText: 'Model "fixture-model" has no API key yet.' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("status").filter({ hasText: "This workspace isn't trusted yet." })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("status").filter({ hasText: "MCP server broken failed to connect" })).toBeVisible({ timeout: 30_000 });
    await expectEnglish(page, "the workspace banners");
  } finally {
    await app.close();
  }
});

test("every Settings page in English", async () => {
  const { app, page } = await openProjectInEnglish(world);
  try {
    await openSettingsInEnglish(page);
    const nav = page.locator("nav").filter({ has: page.getByRole("button", { name: "General", exact: true }) });
    const names = await nav.getByRole("button").allInnerTexts();
    expect(names).toEqual([
      "General",
      "Appearance",
      "Keyboard shortcuts",
      "Agent process",
      "About",
      "Models",
      "Behavior",
      "Permissions",
      "Sandbox",
      "Env & credentials",
      "Sessions and storage",
      "Terminal UI",
    ]);
    for (const name of names) {
      await nav.getByRole("button", { name, exact: true }).click();
      await expectEnglish(page, `Settings · ${name}`);
    }
    await page.getByRole("button", { name: "settings.json", exact: true }).click();
    await expect(page.getByRole("button", { name: "Open containing folder", exact: true })).toBeVisible();
    await expectEnglish(page, "the settings.json preview");
  } finally {
    await app.close();
  }
});

test("every Library page, its dialogs, and the Agent page in English", async () => {
  test.setTimeout(90_000);
  const { app, page } = await openProjectInEnglish(world);
  try {
    await openLibrary(page);
    const tabs = page.locator("nav").filter({ has: page.getByRole("button", { name: /^Skills/ }) });
    const actions: Record<string, string | undefined> = { Skills: "Upload skill", MCP: "Add server", Plugins: "Add marketplace", Hooks: "Add hook" };
    for (const tab of ["Skills", "MCP", "Plugins", "Hooks", "Rules", "Tools"]) {
      await tabs.getByRole("button", { name: new RegExp(`^${tab}`) }).click();
      await expectEnglish(page, `Library · ${tab}`);
      if (tab === "Plugins") {
        await page.getByRole("button", { name: "Marketplace", exact: true }).click();
        await expectEnglish(page, "Library · Plugins · Marketplace");
      }
      const action = actions[tab];
      if (action) await checkDialog(page, action, `Library · ${tab} · ${action}`);
    }
    await tabs.getByRole("button", { name: /^Skills/ }).click();
    await page.getByText("/review", { exact: true }).click();
    await expect(page.getByText("Read the diff.")).toBeVisible();
    await expectEnglish(page, "a skill's details");
    await page.getByRole("button", { name: "Close", exact: true }).click();

    await page.getByRole("button", { name: "Back to conversation", exact: true }).click();
    await page
      .locator("aside")
      .getByRole("button", { name: /^Agent/ })
      .click();
    const agentPage = page.locator("[data-harness]");
    await expect(agentPage).toBeVisible({ timeout: 20_000 });
    const agents = page.locator("[data-agent]");
    for (const name of await agents.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-agent") ?? ""))) {
      await page.locator(`[data-agent="${name}"]`).click();
      await expect(page.locator(`[data-harness="${name}"]`)).toBeVisible({ timeout: 20_000 });
      await expectEnglish(page, `the ${name} Agent`);
    }
    await page.locator('[data-agent="default"]').click();
    for (const tab of await agentPage.getByRole("tab").all()) {
      await tab.click();
      await expectEnglish(page, `the Agent page · ${await tab.innerText()}`);
    }
    await checkDialog(page, "New Agent", "the new-Agent dialog");
    await checkDialog(page, "Compare requests", "the request comparison");
  } finally {
    await app.close();
  }
});

test("the details panel, timeline, and request records in English", async () => {
  test.setTimeout(90_000);
  patchSettings({ harnesses: { default: { trace: { level: "full" } } } });
  world.fixture.script([
    { kind: "tool", name: "Read", input: { file_path: join(world.project, "README.md") } },
    { kind: "text", text: "Read it." },
  ]);
  const { app, page } = await openProjectInEnglish(world);
  try {
    await sendInEnglish(page, "Read the README.");
    await expect(page.getByText("Read it.")).toBeVisible({ timeout: 30_000 });
    await waitForTurnEnd(page);

    await page.getByRole("button", { name: "Details panel", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "Details panel" });
    const tabs = panel.getByRole("tab");
    await expect(tabs).toHaveText(["Changes", "Tasks", "Context", "Timeline", "Background"]);
    for (const tab of await tabs.all()) {
      await tab.click();
      await expectEnglish(page, `the details panel · ${await tab.innerText()}`);
    }

    await panel.getByRole("tab", { name: "Context", exact: true }).click();
    await expect(panel.getByText("Latest actual request", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expectEnglish(page, "the context of the latest request");

    await panel.getByRole("tab", { name: "Timeline", exact: true }).click();
    const list = panel.getByRole("tree", { name: "Records" });
    await expect(list.locator('[data-entry^="request:"]')).toHaveCount(2, { timeout: 20_000 });
    await expectEnglish(page, "the timeline");
    await list.locator('[data-entry^="request:"]').first().click();
    const request = panel.locator("[data-request-detail]");
    await request.getByRole("button", { name: "Show body", exact: true }).click();
    await expect(request.locator("[data-body] pre").first()).toBeVisible({ timeout: 20_000 });
    await expectEnglish(page, "a request record");
    await request.getByRole("button", { name: "Back to records", exact: true }).click();
    await list.locator('[data-entry^="decision:"]').filter({ hasText: "Read" }).first().click();
    const decision = panel.locator("[data-decision-detail]");
    await expect(decision.locator('[data-detail="tool"] dd')).toHaveText("Read");
    await expectEnglish(page, "a decision record");
    await decision.getByRole("button", { name: "Source request", exact: true }).click();
    await expect(request).toBeVisible();
  } finally {
    await app.close();
  }
});

test("the language switches live from Settings and stays after a restart", async () => {
  // Chinese stands in for the system language here.
  const first = await launchApp();
  const { userData } = first;
  try {
    await expect(first.page.getByRole("heading", { name: "欢迎使用 Easy Agent" })).toBeVisible();
    expect(await menuLabels(first.app)).toContain("文件");
    // The check the English screens pass does find the Chinese interface.
    expect(await chineseOnPage(first.page)).toContain("欢迎使用 Easy Agent");
    await first.page.getByRole("button", { name: "设置", exact: true }).click();
    await first.page.getByRole("button", { name: "通用", exact: true }).click();
    await first.page.getByRole("button", { name: "English", exact: true }).click();

    await expect.poll(() => htmlLang(first.page)).toBe("en");
    await expect(first.page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
    await expect(first.page.getByRole("button", { name: "General", exact: true })).toBeVisible();
    await expectEnglish(first.page, "the General settings after switching");
    await expect.poll(() => menuLabels(first.app)).toContain("File");
    // A status the main process sends follows the language too.
    await first.page.getByRole("button", { name: "About", exact: true }).click();
    await expect(first.page.getByRole("status").filter({ hasText: "Development builds don't check for updates" })).toBeVisible();

    // And so do the system dialogs it opens.
    await first.app.evaluate(({ dialog }) => {
      const answer = async (...args: unknown[]) => {
        (globalThis as { dialogTitle?: string }).dialogTitle = (args.at(-1) as { title?: string }).title;
        return { canceled: true, filePaths: [] };
      };
      dialog.showOpenDialog = answer as typeof dialog.showOpenDialog;
    });
    await first.page.getByRole("button", { name: "Back to conversation", exact: true }).click();
    await first.page.getByRole("button", { name: /^Open folder/ }).click();
    await expect.poll(() => first.app.evaluate(() => (globalThis as { dialogTitle?: string }).dialogTitle)).toBe("Open folder");
  } finally {
    await first.app.close();
  }

  const second = await launchApp({ userData });
  try {
    await expect(second.page.getByRole("heading", { name: "Welcome to Easy Agent" })).toBeVisible();
    expect(await htmlLang(second.page)).toBe("en");
    expect(await menuLabels(second.app)).toContain("File");
    await expectEnglish(second.page, "the first-run screen after a restart");

    // Following the system again brings back the pinned Chinese.
    await second.page.getByRole("button", { name: "Settings", exact: true }).click();
    await second.page.getByRole("button", { name: "General", exact: true }).click();
    await second.page.getByRole("button", { name: "System", exact: true }).click();
    await expect.poll(() => htmlLang(second.page)).toBe("zh-CN");
    await expect(second.page.getByRole("button", { name: "通用", exact: true })).toBeVisible();
    await expect.poll(() => menuLabels(second.app)).toContain("文件");
  } finally {
    await second.app.close();
  }
});
