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

interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

/** Every process on the machine with its parent and command line. */
function processTable(): ProcessRow[] {
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    type Row = { ProcessId: number; ParentProcessId: number; CommandLine: string | null };
    const rows = JSON.parse(out) as Row | Row[];
    return [rows].flat().map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId, command: row.CommandLine ?? "" }));
  }
  return execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }));
}

/**
 * The `eagent --rpc` processes the app started, with their command lines.
 * `root` is `app.process().pid`. On Windows Playwright starts Electron
 * through a shell, so `root` is that shell and the Agent processes are its
 * grandchildren; elsewhere they are its children. Either way they are below it.
 */
export function rpcProcesses(root: number): { pid: number; command: string }[] {
  const rows = processTable();
  const below = new Set([root]);
  // A child can be listed before its parent; repeat until no process joins.
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (below.has(row.ppid) && !below.has(row.pid)) {
        below.add(row.pid);
        grew = true;
      }
    }
  }
  return rows.filter((row) => row.pid !== root && below.has(row.pid) && /(^|\s)--rpc(\s|$)/.test(row.command)).map(({ pid, command }) => ({ pid, command }));
}

/** Process ids of the `eagent --rpc` processes the app started; see `rpcProcesses`. */
export function rpcChildren(root: number): number[] {
  return rpcProcesses(root).map((entry) => entry.pid);
}

/** Kill a process the way a crash would end it, without letting it clean up. */
export function killProcess(pid: number): void {
  process.kill(pid, "SIGKILL");
}
