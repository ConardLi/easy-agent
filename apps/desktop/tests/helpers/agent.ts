import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { expect, type Page } from "@playwright/test";
// The repository's scripted Anthropic API; the Agent the app starts talks to it instead of a real provider.
import { type AnthropicFixture, createAnthropicFixture } from "../../../../src/scripts/fixtures/anthropicFixture";
import { answerFolderDialog, type LaunchedApp, launchApp } from "./app";
import type { Prefs } from "../../src/shared/contract";

export interface AgentWorld {
  fixture: AnthropicFixture;
  /** Environment for the app: an isolated home and the fixture as the model provider. */
  env: Record<string, string>;
  /** A project folder to open as a workspace. */
  project: string;
  home: string;
}

/** A scripted model, an empty home directory, and a small project. */
export async function createAgentWorld(): Promise<AgentWorld> {
  // The native realpath expands Windows short names (RUNNER~1) the way the app's own realpath does.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "easy-agent-desktop-world-")));
  const home = join(root, "home");
  const project = join(root, "demo-project");
  mkdirSync(join(home, ".easy-agent"), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), "# Demo\n\nA project for desktop tests.");

  const fixture = createAnthropicFixture();
  await fixture.start(home);
  return {
    fixture,
    project,
    home,
    env: {
      HOME: home,
      USERPROFILE: home,
      EASY_AGENT_API_KEY: "fixture-token",
      EASY_AGENT_DISABLE_HOOKS: "1",
      NO_COLOR: "1",
    },
  };
}

/** Launch the app on the world's project and wait until its Agent is ready. */
export async function openProject(world: AgentWorld, prefs: Partial<Prefs> = { theme: "dark" }): Promise<LaunchedApp> {
  const launched = await launchApp({ prefs, env: world.env });
  await answerFolderDialog(launched.app, world.project);
  await launched.page.getByRole("button", { name: /^打开文件夹/ }).click();
  await expect(launched.page.getByPlaceholder("在 demo-project 里想做点什么？")).toBeVisible({ timeout: 20_000 });
  return launched;
}

/**
 * Send a prompt once the previous turn has ended. The reply text shows up
 * before the turn ends, and Enter during a turn leaves the prompt in the
 * composer, so a test that sends again right after seeing a reply waits here.
 */
export async function send(page: Page, text: string): Promise<void> {
  const input = page.getByRole("textbox", { name: "消息" });
  await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0, { timeout: 20_000 });
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveValue("");
}

export const sessionRow = (page: Page, title: string) => page.locator("nav").getByRole("button", { name: title, exact: true });

/** The key the Agent's state file uses for a project: the resolved path with forward slashes. */
export function trustKey(path: string): string {
  return resolve(path).split(sep).join("/");
}

/** Process ids of the `eagent --rpc` children of `parent`, on POSIX and Windows. */
export function rpcChildren(parent: number): number[] {
  if (process.platform === "win32") {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent}" | Where-Object { $_.CommandLine -match '--rpc' } | ForEach-Object { $_.ProcessId }`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
    return out.split(/\s+/).filter(Boolean).map(Number);
  }
  try {
    return execFileSync("pgrep", ["-P", String(parent), "-f", "--", "--rpc"], { encoding: "utf8" })
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
  } catch {
    // pgrep exits 1 when nothing matches.
    return [];
  }
}

/** Kill a process the way a crash would end it, without letting it clean up. */
export function killProcess(pid: number): void {
  process.kill(pid, "SIGKILL");
}
