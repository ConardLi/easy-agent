import { expect, type Page, test } from "@playwright/test";
import type { Prefs } from "../../src/shared/contract";
import type { AgentWorld } from "./agent";
import { answerFolderDialog, type LaunchedApp, launchApp } from "./app";

/** The system language an English run stands in for (see `langFlag`). */
export const ENGLISH = "en-US";

/** Han, kana, Hangul, and the CJK and full-width punctuation the Chinese interface uses. */
const CJK = /[⺀-⿟　-〿぀-ヿ㄀-ㄯ㆐-ㇿ㐀-䶿一-鿿가-힯豈-﫿︰-﹏＀-￯]/;

/** Language names shown in their own language: the interface language setting and the Agent's reply languages. */
const OWN_NAMES = ["简体中文", "繁體中文", "日本語", "中文"];

/**
 * Lines of the page's visible text (`document.body.innerText`), and the
 * labels, titles, and placeholders of its elements, that contain CJK
 * characters other than the language names.
 */
export async function chineseOnPage(page: Page): Promise<string[]> {
  const texts = await page.evaluate(() => {
    const attributes = ["aria-label", "title", "placeholder"].flatMap((name) =>
      [...document.querySelectorAll(`[${name}]`)].map((element) => `[${name}] ${element.getAttribute(name)}`),
    );
    return [...document.body.innerText.split("\n"), ...attributes];
  });
  return texts.map((text) => text.trim()).filter((text) => CJK.test(OWN_NAMES.reduce((rest, name) => rest.replaceAll(name, ""), text)));
}

/**
 * Check the page twice, so text that arrives just after a click or a load is
 * checked as well. With CAPTURE_UI=1 each checked screen is saved to the
 * ignored test output directory for a look at the English layout.
 */
export async function expectEnglish(page: Page, where: string): Promise<void> {
  const first = await chineseOnPage(page);
  await page.waitForTimeout(400);
  expect([...new Set([...first, ...(await chineseOnPage(page))])], `Chinese text on ${where}`).toEqual([]);
  if (process.env.CAPTURE_UI === "1") {
    const name = where.replace(/\W+/g, "-").replace(/^-|-$/g, "").toLowerCase();
    await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
  }
}

/** Launch in English, open the world's project, and (unless `wait` is false) wait until its Agent is ready. */
export async function openProjectInEnglish(
  world: AgentWorld,
  { prefs = { theme: "dark" }, env = world.env, wait = true }: { prefs?: Partial<Prefs>; env?: Record<string, string>; wait?: boolean } = {},
): Promise<LaunchedApp> {
  const launched = await launchApp({ prefs, env, lang: ENGLISH });
  await answerFolderDialog(launched.app, world.project);
  await launched.page.getByRole("button", { name: /^Open folder/ }).click();
  const composer = launched.page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible({ timeout: 20_000 });
  if (wait) await expect(composer).toHaveAttribute("placeholder", "What do you want to do in demo-project?", { timeout: 20_000 });
  return launched;
}

/** `send` for the English interface: wait for the previous turn to end, then send a prompt. */
export async function sendInEnglish(page: Page, text: string): Promise<void> {
  const input = page.getByRole("textbox", { name: "Message" });
  await expect(page.getByRole("button", { name: "Interrupt" })).toHaveCount(0, { timeout: 20_000 });
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveValue("");
}

export async function waitForTurnEnd(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Interrupt" })).toHaveCount(0, { timeout: 30_000 });
}
