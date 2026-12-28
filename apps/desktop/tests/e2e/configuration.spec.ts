import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createAgentWorld, openProject, send, type AgentWorld } from "../helpers/agent";

let world: AgentWorld;
const file = () => join(world.home, ".easy-agent", "settings.json");
const settings = () => JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown>;
const profile = () => (settings().models as Record<string, Record<string, unknown>>)["fixture-model"]!;
async function models(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "模型", exact: true }).click();
  await expect(page.getByRole("heading", { name: "默认模型", exact: true })).toBeVisible();
}
async function saveProvider(page: Page) {
  await page.getByRole("button", { name: "预览并保存" }).click();
  await page.getByRole("button", { name: "确认保存" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 20_000 });
}
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

test("no-profile startup keeps settings available and explains the first model request", async ({ baseURL: _baseURL }, info) => {
  writeFileSync(file(), "{}");
  const { app, page } = await openProject(world);
  try {
    await models(page);
    await expect(page.getByRole("status")).toContainText("还没有配置模型");
    await page.screenshot({ path: info.outputPath("no-profile-configuration.png"), animations: "disabled" });
    await expect(page.getByText("推理预算", { exact: true })).toHaveCount(0);
    await expect(page.locator('[data-row="reasoning.budgetTokens"]')).toHaveCount(0);
    // Advanced overrides remain available to the SDK without a control in the connection UI.
    const budget = () => (settings().harnesses as Record<string, { reasoning?: { budgetTokens?: number } }> | undefined)?.default?.reasoning?.budgetTokens;
    const writeBudget = (value: number | null) =>
      page.evaluate(async (budgetTokens) => {
        const { activeId } = await window.easyAgent.workspaces.get();
        const spec = budgetTokens === null ? {} : { reasoning: { budgetTokens } };
        const result = await window.easyAgent.agent.call(activeId ?? "", "harness/write", { name: "default", spec });
        if (!result.ok) throw new Error(result.error.message);
      }, value);
    expect(budget()).toBeUndefined();
    await writeBudget(2000);
    expect(budget()).toBe(2000);
    await writeBudget(null);
    expect(budget()).toBeUndefined();
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await send(page, "检查这个项目");
    await expect(page.getByRole("main").getByText("还没有可用的模型，这条消息没有发出去")).toBeVisible();
    expect(world.fixture.requests).toHaveLength(0);
    // The failed turn's notice opens the model settings.
    await page.getByRole("alert").getByRole("button", { name: "去设置模型" }).click();
    await expect(page.getByRole("heading", { name: "默认模型", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Anthropic", exact: true })).toBeVisible();
  } finally {
    await app.close();
  }
});

test("unknown settings remain visible as diagnostics and block model use without rewriting the file", async () => {
  const original = JSON.stringify({ ...settings(), unknownOption: "private-invalid-value" });
  writeFileSync(file(), original);
  const { app, page } = await openProject(world);
  try {
    await send(page, "检查配置");
    await expect(page.getByRole("main").getByText(/unknown setting "unknownOption"/)).toBeVisible();
    expect(world.fixture.requests).toHaveLength(0);
    await models(page);
    await expect(page.getByRole("button", { name: "Anthropic", exact: true })).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain("private-invalid-value");
    expect(readFileSync(file(), "utf8")).toBe(original);
  } finally {
    await app.close();
  }
});

test("ambient vendor credentials do not override the selected profile", async () => {
  const canonical = { ...profile(), apiKey: "${EASY_AGENT_API_KEY}" };
  writeFileSync(
    file(),
    JSON.stringify({
      ...settings(),
      models: { "fixture-model": canonical },
      harnesses: { default: { model: { main: "fixture-model" } } },
      env: { EASY_AGENT_API_KEY: "fixture-token", ANTHROPIC_API_KEY: "ambient-key", ANTHROPIC_AUTH_TOKEN: "ambient-token" },
    }),
  );
  world.fixture.script([{ kind: "text", text: "使用所选连接" }]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "检查已保存连接");
    expect(profile()).toEqual(canonical);
    await expect(page.getByRole("main").getByText("使用所选连接", { exact: true })).toBeVisible();
    expect(world.fixture.requests.at(-1)?.headers["x-api-key"]).toBe("fixture-token");
    expect(world.fixture.requests.at(-1)?.headers.authorization).toBeUndefined();
  } finally {
    await app.close();
  }
});

test("custom authentication and a profile helper survive reload; no-auth removes credentials", async ({ baseURL: _baseURL }, info) => {
  writeFileSync(
    file(),
    JSON.stringify({
      ...settings(),
      models: {
        "fixture-model": {
          ...profile(),
          apiKey: { helper: `${JSON.stringify(process.execPath)} -e "process.stdout.write('helper-fixture')"` },
          authentication: { type: "header", name: "X-Gateway-Credential", prefix: "Key " },
          protocolOptions: { anthropic: { countTokens: false, adaptiveThinking: false } },
          capabilities: { contextWindow: 32000, reasoning: false, vision: false, tools: true },
        },
      },
    }),
  );
  world.fixture.script([
    { kind: "text", text: "ok" },
    { kind: "text", text: "ok" },
  ]);
  let { app, page } = await openProject(world);
  try {
    await models(page);
    await page
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .first()
      .click();
    await expect(page.getByLabel("认证头名称")).toHaveValue("X-Gateway-Credential");
    await page.getByRole("button", { name: "检测", exact: true }).click();
    await expect(page.getByText(/连接正常 · \d+ms/)).toBeVisible({ timeout: 20000 });
    expect(world.fixture.requests.at(-1)?.headers["x-gateway-credential"]).toBe("Key helper-fixture");
    expect(world.fixture.requests.at(-1)?.headers["x-api-key"]).toBeUndefined();
    const name = page.getByLabel("认证头名称");
    await name.fill("X-Second-Credential");
    await name.blur();
    await saveProvider(page);
    await expect.poll(() => profile().authentication).toEqual({ type: "header", name: "X-Second-Credential", prefix: "Key " });
    await page.getByRole("button", { name: "高级设置", exact: true }).click();
    await expect(page.getByRole("button", { name: "查看写入的配置" })).toHaveCount(0);
    await expect(page.getByText("API Key 辅助命令", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("profile-helper-custom-auth.png"), animations: "disabled" });
    await page.getByLabel("API Key 辅助命令").scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("profile-helper-advanced.png"), animations: "disabled" });
    await app.close();
    ({ app, page } = await openProject(world));
    await models(page);
    await page
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .first()
      .click();
    await expect(page.getByLabel("认证头名称")).toHaveValue("X-Second-Credential");
    await page
      .getByRole("combobox")
      .filter({ has: page.getByRole("option", { name: "自定义认证头", exact: true }) })
      .selectOption("none");
    await saveProvider(page);
    await expect.poll(() => profile().authentication).toEqual({ type: "none" });
    expect(profile().apiKey).toBeUndefined();
    expect(profile().protocolOptions).toEqual({ anthropic: { countTokens: false, adaptiveThinking: false } });
    expect(profile().capabilities).toEqual({ contextWindow: 32000, reasoning: false, vision: false, tools: true });
    await page.getByRole("button", { name: "检测", exact: true }).click();
    await expect(page.getByText(/连接正常 · \d+ms/)).toBeVisible({ timeout: 20000 });
    expect(world.fixture.requests.at(-1)?.headers["x-second-credential"]).toBeUndefined();
    expect(world.fixture.requests.at(-1)?.headers["x-api-key"]).toBeUndefined();
    await page.screenshot({ path: info.outputPath("profile-no-auth.png"), animations: "disabled" });
  } finally {
    await app.close();
  }
});

test("a provider added to an empty setup becomes the default, so the first message reaches the model", async () => {
  // Keep the empty profile list, but do not let a title request race the first-reply check.
  writeFileSync(file(), JSON.stringify({ autoTitle: false }));
  world.fixture.script([{ kind: "text", text: "pong" }]);
  const { app, page } = await openProject(world);
  try {
    await models(page);
    await page.getByRole("button", { name: "Anthropic", exact: true }).click();
    const url = page.getByPlaceholder("https://api.example.com/v1");
    await url.fill(world.fixture.baseURL);
    await url.blur();
    const key = page.getByPlaceholder("${环境变量名} 或 API Key");
    await key.fill("${EASY_AGENT_API_KEY}");
    await key.blur();
    await saveProvider(page);
    // The template adds two enabled models; the first becomes the default.
    await expect.poll(() => Object.keys((settings().models ?? {}) as object).length).toBe(2);
    await expect.poll(() => settings().model).toBe(Object.keys(settings().models as object)[0]);

    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await send(page, "ping");
    await expect(page.getByRole("main").getByText("pong")).toBeVisible({ timeout: 20_000 });
    expect(world.fixture.requests).toHaveLength(1);
  } finally {
    await app.close();
  }
});

test("a key typed on the Models page goes to the credential store and the settings file keeps only a reference", async () => {
  // Keep the empty profile list, but do not let a title request race the first-reply check.
  writeFileSync(file(), JSON.stringify({ autoTitle: false }));
  world.fixture.script([{ kind: "text", text: "pong" }]);
  const { app, page } = await openProject(world);
  try {
    await models(page);
    await page.getByRole("button", { name: "Anthropic", exact: true }).click();
    const url = page.getByPlaceholder("https://api.example.com/v1");
    await url.fill(world.fixture.baseURL);
    await url.blur();
    const key = page.getByPlaceholder("${环境变量名} 或 API Key");
    await key.fill("sk-typed-0123456789");
    await key.blur();
    await saveProvider(page);
    await expect(page.getByText("API Key 存在系统凭据存储里，命令行 eagent 也读得到；也可以填写环境变量引用")).toBeVisible();
    await expect.poll(() => Object.keys((settings().models ?? {}) as object).length).toBe(2);
    const profiles = Object.values(settings().models as Record<string, { apiKey?: string }>);
    expect(profiles.map((p) => p.apiKey)).toEqual(["${EASY_AGENT_KEY_ANTHROPIC}", "${EASY_AGENT_KEY_ANTHROPIC}"]);
    expect(readFileSync(file(), "utf8")).not.toContain("sk-typed");
    // The test launch picks the file store in the test's home (EASY_AGENT_CREDENTIAL_STORE=file).
    const stored = JSON.parse(readFileSync(join(world.home, ".easy-agent", "credentials.json"), "utf8"));
    expect(stored).toEqual({ EASY_AGENT_KEY_ANTHROPIC: "sk-typed-0123456789" });
    // A saved key reaches Agent processes when they restart, which the app does right away.
    await expect(page.getByText("密钥已存进系统凭据存储，Agent 进程已重启")).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await send(page, "ping");
    await expect(page.getByRole("main").getByText("pong")).toBeVisible({ timeout: 20_000 });
    expect(world.fixture.requests).toHaveLength(1);
    expect(world.fixture.requests[0]?.headers["x-api-key"]).toBe("sk-typed-0123456789");
  } finally {
    await app.close();
  }
});

test("with two models and no default, the composer asks for one before sending", async () => {
  const fixture = profile();
  const { model: _default, ...rest } = settings();
  writeFileSync(file(), JSON.stringify({ ...rest, models: { "fixture-a": fixture, "fixture-b": fixture } }));
  world.fixture.script([{ kind: "text", text: "pong" }]);
  const { app, page } = await openProject(world);
  try {
    await expect(page.getByText("有 2 个模型，但还没有选定默认模型。选一个后才能发送消息。")).toBeVisible({ timeout: 20_000 });
    const selector = page.getByRole("button", { name: /^选择模型：/ });
    await expect(selector).toHaveText("未选择模型");

    const input = page.getByRole("textbox", { name: "消息" });
    await input.fill("ping");
    await input.press("Enter");
    // Nothing is sent: the text stays and the model picker opens.
    await expect(page.getByPlaceholder("搜索已配置的模型")).toBeVisible();
    await expect(input).toHaveValue("ping");
    expect(world.fixture.requests).toHaveLength(0);

    await page.getByPlaceholder("搜索已配置的模型").fill("fixture-b");
    await page.getByPlaceholder("搜索已配置的模型").press("Enter");
    await expect(selector).toHaveText("fixture-model · fixture-b");
    await input.press("Enter");
    await expect(page.getByRole("main").getByText("pong")).toBeVisible({ timeout: 20_000 });
    expect(world.fixture.requests).toHaveLength(1);
  } finally {
    await app.close();
  }
});
