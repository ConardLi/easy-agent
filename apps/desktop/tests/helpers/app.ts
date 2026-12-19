import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import type { Prefs } from "../../src/shared/contract";

/** Window content size used by every screenshot, here and in the style reference. */
export const WINDOW = { width: 1280, height: 800 };

/** Screenshots are taken at 1x so they do not depend on the display. */
export const ELECTRON_FLAGS = ["--force-device-scale-factor=1"];

/**
 * The tests read the Chinese interface, and CI machines run English systems,
 * so the app is started with the system language pinned: `--lang` takes the
 * place of the system's preferred languages (src/main/locale.ts).
 */
export const langFlag = (lang = "zh-CN") => `--lang=${lang}`;

const APP_DIR = resolve(import.meta.dirname, "../..");

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  userData: string;
}

export function electronEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(env)) {
    if (/^(?:EASY_AGENT_|ANTHROPIC_|OPENAI_|GOOGLE_|GEMINI_)/.test(key) || /(?:^|_)(?:API_KEY|AUTH_TOKEN|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/.test(key))
      delete env[key];
  }
  return { ...env, ...extra };
}

export async function fitWindow(app: ElectronApplication, page: Page): Promise<void> {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height), WINDOW);
  // CI displays can be smaller than the window, which then gets clamped; pin the viewport instead.
  await page.setViewportSize(WINDOW);
  await page.waitForFunction((size) => window.innerWidth === size.width && window.innerHeight === size.height, WINDOW);
  await page.evaluate(() => document.fonts.ready);
}

/**
 * Start the built app (`npm run build`) with its own data directory and the given preferences.
 * `lang` stands in for the system language (Chinese by default); null leaves the system's.
 */
export async function launchApp(
  options: { prefs?: Partial<Prefs>; userData?: string; env?: Record<string, string>; lang?: string | null } = {},
): Promise<LaunchedApp> {
  const userData = options.userData ?? mkdtempSync(join(tmpdir(), "easy-agent-desktop-"));
  if (options.prefs) writeFileSync(join(userData, "preferences.json"), JSON.stringify(options.prefs));
  const lang = options.lang === null ? [] : [langFlag(options.lang)];
  const app = await electron.launch({
    args: [...ELECTRON_FLAGS, ...lang, APP_DIR],
    // The window opens without taking focus, so a test run does not interrupt the developer.
    env: electronEnv({
      EASY_AGENT_DESKTOP_USER_DATA: userData,
      EASY_AGENT_DESKTOP_SHOW_INACTIVE: "1",
      // Keys a test saves go to a file in the test's home, never the machine's keychain.
      EASY_AGENT_CREDENTIAL_STORE: "file",
      ...options.env,
    }),
  });
  const page = await app.firstWindow();
  await page.locator("aside, main").first().waitFor();
  await fitWindow(app, page);
  return { app, page, userData };
}

/** Make the system folder dialog return `path` instead of opening. */
export async function answerFolderDialog(app: ElectronApplication, path: string): Promise<void> {
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, path);
}
