/**
 * The packaged app (electron-builder `--dir`) opens a workspace and
 * completes a turn with the Agent and ripgrep it carries. The turn runs a
 * Grep call against the repository's fixture model; a fake `rg` first on the
 * PATH the app inherits shows which ripgrep answered.
 *
 * `npm run test:packaged` builds the app first; set
 * EASY_AGENT_PACKAGED_SKIP_BUILD=1 to test an existing release/ folder.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { _electron as electron, type ElectronApplication, expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, send } from "../helpers/agent";
import { answerFolderDialog, ELECTRON_FLAGS, electronEnv } from "../helpers/app";

const APP_DIR = resolve(import.meta.dirname, "../..");
const REPO_DIR = resolve(APP_DIR, "../..");

/** Where electron-builder `--dir` leaves the app for this machine, and its resources folder. */
function packagedApp(): { executable: string; resources: string } {
  const release = join(APP_DIR, "release");
  if (process.platform === "darwin") {
    const bundle = join(release, process.arch === "arm64" ? "mac-arm64" : "mac", "Easy Agent.app");
    return { executable: join(bundle, "Contents", "MacOS", "Easy Agent"), resources: join(bundle, "Contents", "Resources") };
  }
  if (process.platform === "win32") {
    const dir = join(release, "win-unpacked");
    return { executable: join(dir, "Easy Agent.exe"), resources: join(dir, "resources") };
  }
  const dir = join(release, "linux-unpacked");
  return { executable: join(dir, "easy-agent-desktop"), resources: join(dir, "resources") };
}

/** Command lines of the processes `parent` started. */
function childCommandLines(parent: number): string[] {
  if (process.platform === "win32") {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent}" | ForEach-Object { $_.CommandLine }`;
    return execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  }
  return execFileSync("ps", ["-A", "-ww", "-o", "ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null && Number(match[1]) === parent)
    .map((match) => match[2]!);
}

/** The text of every tool result in a request the fixture received. */
function toolResults(messages: unknown[]): string[] {
  const results: string[] = [];
  for (const message of messages as { content?: unknown }[]) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: string; content?: unknown }[]) {
      if (block.type !== "tool_result") continue;
      const content = block.content;
      results.push(typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "");
    }
  }
  return results;
}

/**
 * PATH for the app. On macOS and Linux a fake `rg` comes first, ahead of any
 * system one; Windows cannot run the fake, so folders holding an `rg.exe` are
 * left out there. Either way only the app's own ripgrep, which it puts ahead
 * of all of these, prints real results.
 */
function pathWithFakeRipgrep(root: string): string {
  const inherited = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(Boolean);
  if (process.platform === "win32") return inherited.filter((dir) => !existsSync(join(dir, "rg.exe"))).join(delimiter);
  const fake = join(root, "fake-bin");
  mkdirSync(fake);
  writeFileSync(join(fake, "rg"), "#!/bin/sh\necho 'FAKE-RG: not the bundled ripgrep'\n");
  chmodSync(join(fake, "rg"), 0o755);
  return [fake, ...inherited].join(delimiter);
}

let world: AgentWorld;

test.beforeAll(() => {
  if (process.env.EASY_AGENT_PACKAGED_SKIP_BUILD === "1") return;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(process.execPath, [join(APP_DIR, "node_modules", "electron-vite", "bin", "electron-vite.js"), "build"], { cwd: APP_DIR, stdio: "inherit", env });
  execFileSync(process.execPath, [join(APP_DIR, "scripts", "package.mjs"), "--dir"], { cwd: APP_DIR, stdio: "inherit", env });
});

test.beforeEach(async () => {
  world = await createAgentWorld();
});

test.afterEach(async () => {
  await world.fixture.close();
});

test("the packaged app completes a turn with its bundled Agent and ripgrep", async () => {
  const { executable, resources } = packagedApp();
  expect(existsSync(executable), `${executable} is missing; build with npm run package:dir`).toBe(true);
  const repoVersion = (JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")) as { version: string }).version;
  const bundledVersion = (JSON.parse(readFileSync(join(resources, "eagent", "package.json"), "utf8")) as { version: string }).version;
  expect(bundledVersion).toBe(repoVersion);

  const root = mkdtempSync(join(tmpdir(), "easy-agent-packaged-"));
  const userData = join(root, "user-data");
  mkdirSync(userData);
  writeFileSync(join(userData, "preferences.json"), JSON.stringify({ theme: "dark", checkForUpdates: false }));
  world.fixture.script([
    { kind: "tool", name: "Grep", input: { pattern: "desktop tests" } },
    { kind: "text", text: "README.md 第 3 行提到了桌面端测试。" },
  ]);

  let app: ElectronApplication | undefined;
  try {
    const env = electronEnv({ ...world.env, EASY_AGENT_DESKTOP_USER_DATA: userData, EASY_AGENT_DESKTOP_SHOW_INACTIVE: "1" });
    // Windows names it Path; leave exactly one entry.
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.PATH = pathWithFakeRipgrep(root);
    app = await electron.launch({ executablePath: executable, args: ELECTRON_FLAGS, env });
    const page = await app.firstWindow();
    await page.locator("aside, main").first().waitFor();

    // Open the workspace and run one turn.
    await answerFolderDialog(app, world.project);
    await page.getByRole("button", { name: /^打开文件夹/ }).click();
    await expect(page.getByPlaceholder("在 demo-project 里想做点什么？")).toBeVisible({ timeout: 30_000 });
    await send(page, "哪里提到了桌面端测试？");
    await expect(page.getByText("README.md 第 3 行提到了桌面端测试。")).toBeVisible({ timeout: 30_000 });

    // The Grep result came from the bundled ripgrep: rg's relative paths, not the fake rg or the grep fallback's absolute paths.
    expect(world.fixture.requests).toHaveLength(2);
    const [result] = toolResults(world.fixture.requests[1]!.messages);
    // rg prints ./README.md, or .\\README.md on Windows.
    expect(result).toMatch(/^(?:\.[\\/])?README\.md:3:A project for desktop tests\.$/);

    // The Agent process is the app's own copy of eagent.
    const agentScript = join(resources, "eagent", "dist", "eagent.js");
    const commands = childCommandLines(app.process().pid!);
    // Windows paths compare case-insensitively (the drive letter's case can differ).
    const comparable = (text: string) => (process.platform === "win32" ? text.toLowerCase() : text);
    expect(
      commands.some((command) => comparable(command).includes(comparable(agentScript)) && command.includes("--rpc")),
      `no child runs ${agentScript} --rpc:\n${commands.join("\n")}`,
    ).toBe(true);

    // The About page reports that version, and a packaged app can check for updates.
    await page.getByRole("button", { name: "设置" }).click();
    await page.getByRole("button", { name: "关于", exact: true }).click();
    await expect(page.getByText(`Agent 核心 eagent ${repoVersion}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "检查更新" })).toBeEnabled();
  } finally {
    await app?.close();
  }
});
