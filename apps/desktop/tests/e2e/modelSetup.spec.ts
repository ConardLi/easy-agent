import { measure, serviceMs } from "../helpers/interactionMetrics";
import { fixtureProfile, FIXTURE_MODEL } from "../../../../src/scripts/fixtures/anthropicFixture";
import { unlinkSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { ModelProfileConfig } from "../../src/shared/agent";
import { createAgentWorld, openProject, send, trustKey, type AgentWorld } from "../helpers/agent";

let world: AgentWorld;
let endpoint: Server;
let baseURL: string;
let listing: "ok" | "pending" | "malformed" | number;
let cancelled: boolean;
const file = () => join(world.home, ".easy-agent", "settings.json");
const credentials = () => join(world.home, ".easy-agent", "credentials.json");
const settings = () => JSON.parse(readFileSync(file(), "utf8"));
const models = Array.from({ length: 12 }, (_, i) => ({
  id: `chat-${String.fromCharCode(65 + i)}`,
  ...(i === 1 ? { context_window: 64000, input_modalities: ["text", "image"] } : {}),
}));
test.beforeEach(async () => {
  world = await createAgentWorld();
  writeFileSync(file(), JSON.stringify({ autoTitle: false }));
  listing = "ok";
  cancelled = false;
  endpoint = createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      if (listing === "pending") {
        res.on("close", () => {
          cancelled = true;
        });
        return;
      }
      if (typeof listing === "number" && listing !== 200) {
        res.writeHead(listing);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(listing === "malformed" ? { wrong: true } : { data: listing === 200 ? [] : [...models, { id: "text-embedding-3-small" }] }));
      return;
    }
    const upstream = request(new URL(req.url!, world.fixture.baseURL), { method: req.method, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
  const address = endpoint.address();
  if (!address || typeof address === "string") throw Error("No port");
  baseURL = `http://127.0.0.1:${address.port}`;
});
test.afterEach(async () => {
  endpoint.closeAllConnections();
  endpoint.close();
  await world.fixture.close();
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
async function modelsPage(page: Page) {
  await button(page, "设置").click();
  await button(page, "模型").click();
  await expect(page.getByRole("heading", { name: "默认模型" })).toBeVisible();
}
async function addProvider(page: Page) {
  await modelsPage(page);
  await button(page, "连接自定义服务").click();
  const modal = page.getByRole("dialog");
  await modal.getByPlaceholder("例如 公司网关").fill("Local test");
  await modal.getByRole("combobox").selectOption("anthropic");
  await modal.getByPlaceholder("https://llm.example.com/v1").fill(baseURL);
  await modal.getByRole("button", { name: "添加", exact: true }).click();
}
async function preview(page: Page) {
  await button(page, "预览并保存").click();
  const modal = page.getByRole("dialog");
  await expect(modal).toContainText("~/.easy-agent/settings.json");
  return modal;
}

async function expectCompactModel(row: Locator) {
  await expect(row).toBeVisible();
  await expect(row.getByRole("button", { name: "检测", exact: true })).toBeVisible();
  await expect(row.locator("details, summary, dl")).toHaveCount(0);
  await expect(row).not.toContainText(/上下文|视觉|推理|工具调用|不支持工具|服务商声明|能力声明|已验证|输入上限|输出上限/);
}

async function expectIdentityFields(dialog: Locator) {
  await expect(dialog.getByLabel("模型 ID", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("显示名称", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("textbox")).toHaveCount(2);
  await dialog.getByRole("button", { name: "自定义配置 ID" }).click();
  await expect(dialog.getByLabel(/配置 ID/)).toBeVisible();
  await expect(dialog.getByRole("textbox")).toHaveCount(3);
  await expect(dialog.locator('select, input[type="number"], [role="switch"], [role="combobox"]')).toHaveCount(0);
  await expect(dialog).not.toContainText(/上下文|视觉|推理|工具调用|输入上限|输出上限|最大输出|maxTokens/);
}

// Read capability evidence through the same SDK as the desktop, without probing a provider.
async function metadata(page: Page, model: string | ModelProfileConfig) {
  return page.evaluate(async (input) => {
    const { activeId } = await window.easyAgent.workspaces.get();
    if (!activeId) throw new Error("Expected an active workspace");
    if (typeof input === "string") {
      const snapshot = await window.easyAgent.agent.call(activeId, "config/read", {});
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      return snapshot.result.models.profiles[input]?.metadata;
    }
    const result = await window.easyAgent.agent.call(activeId, "models/metadata", { profile: input });
    if (!result.ok) throw new Error(result.error.message);
    return result.result;
  }, model);
}

test("discover and probe a draft, save the selected model and chat on the first turn after restart", async () => {
  test.setTimeout(60_000);
  unlinkSync(join(world.project, "README.md"));
  let { page, app } = await openProject(world);
  const start = performance.now();
  try {
    await addProvider(page);
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("test-connection-key");
    await button(page, "获取模型").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("checkbox")).toHaveCount(12);
    await expect(dialog).not.toContainText("embedding");
    await expect(dialog.locator("details, summary, dl")).toHaveCount(0);
    await expect(dialog).not.toContainText(/上下文|视觉|推理|工具调用|服务商声明/);
    await dialog.getByRole("checkbox", { name: "chat-B" }).check();
    await button(page, "完成").click();
    const row = page.locator('[data-model="chat-B"]');
    await expectCompactModel(row);
    expect(world.fixture.requests).toHaveLength(0);
    world.fixture.script([
      { kind: "text", text: "OK" },
      { kind: "tool", name: "check_connection", input: {} },
      { kind: "tool", name: "check_connection", input: {} },
    ]);
    await row.getByRole("button", { name: "检测" }).click();
    const result = row.getByRole("button", { name: /连接正常 · \d+ms/ });
    await expect(result).toBeVisible();
    await expectCompactModel(row);
    await expect(dialog).toHaveCount(0);
    await result.click();
    await expect(dialog.getByText("已验证", { exact: true })).toHaveCount(3);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(world.fixture.requests.map((r) => r.body.model)).toEqual(["chat-B", "chat-B", "chat-B"]);
    expect(world.fixture.requests[0]?.headers["x-api-key"]).toBe("test-connection-key");
    expect(world.fixture.requests[1]?.body.tool_choice).toBeUndefined();
    expect(world.fixture.requests[2]?.body.tool_choice).toEqual({ type: "tool", name: "check_connection" });
    await preview(page);
    await expect(dialog).toContainText("chat-B");
    await expect(dialog).toContainText("默认模型将从 未设置 改为 chat-B");
    await button(page, "取消").click();
    expect(settings()).toEqual({ autoTitle: false });
    expect(existsSync(credentials())).toBe(false);
    await preview(page);
    const confirmation = performance.now();
    await button(page, "确认保存").click();
    const decision = performance.now();
    await expect(dialog).toHaveCount(0, { timeout: 20000 });
    expect(settings().model).toBe("chat-B");
    expect(Object.keys(settings().models)).toEqual(["chat-B"]);
    expect(settings().models["chat-B"].discovery).toMatchObject({
      declared: { contextWindow: 64000, vision: true },
      verified: { tools: true, forcedTools: true },
    });
    expect(readFileSync(file(), "utf8")).not.toContain("test-connection-key");
    await app.close();
    ({ app, page } = await openProject(world));
    world.fixture.script([{ kind: "text", text: "回复成功" }]);
    const chat = await measure(page, world.fixture, "回复成功");
    await send(page, "你好");
    await expect(page.getByRole("main").getByText("回复成功")).toBeVisible({ timeout: 20000 });
    expect(world.fixture.requests.map((r) => r.body.model)).toEqual(["chat-B", "chat-B", "chat-B", "chat-B"]);
    expect(world.fixture.requests[3]?.headers["x-api-key"]).toBe("test-connection-key");
    const firstReplyMs = Math.round(performance.now() - start);
    expect(await chat.finish("settings-first-chat")).toMatchObject({ main: 1, bash: 0, prompts: 0 });
    console.log(
      "SETUP",
      JSON.stringify({
        route: "settings",
        firstReplyMs,
        confirmActionMs: Math.round(decision - confirmation),
        probes: 3,
        serviceMs: serviceMs(world.fixture.requests),
      }),
    );
    await modelsPage(page);
    await page
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .first()
      .click();
    const restored = page.locator('[data-model="chat-B"]');
    await expectCompactModel(restored);
    await expect(restored).not.toContainText("连接正常");
    expect(await metadata(page, "chat-B")).toMatchObject({
      contextWindow: 64000,
      contextWindowSource: "provider",
      vision: true,
      tools: true,
      forcedTools: true,
      sources: { vision: "provider", tools: "verified", forcedTools: "verified" },
    });
    expect(world.fixture.requests).toHaveLength(4);
  } finally {
    await app.close();
  }
});

for (const route of ["default", "auto", "auto-inconclusive"] as const) {
  const inconclusive = route === "auto-inconclusive";
  const title = inconclusive
    ? "auto in-chat setup needs one decision when the optional tool probe replies with text and forced tools work"
    : `${route} in-chat setup checks only the selected model and needs one scoped decision`;
  test(title, async () => {
    test.setTimeout(60000);
    unlinkSync(join(world.project, "README.md"));
    writeFileSync(file(), JSON.stringify({ autoTitle: false, model: FIXTURE_MODEL, models: { [FIXTURE_MODEL]: fixtureProfile(world.fixture.baseURL) } }));
    writeFileSync(
      join(world.home, ".easy-agent", "state.json"),
      JSON.stringify({ version: 1, prefs: {}, projects: { [trustKey(world.project)]: { trusted: true } } }),
    );
    let { app, page } = await openProject(world);
    try {
      if (route !== "default") {
        await button(page, "询问").click();
        await page.getByRole("menuitem", { name: /^自动/ }).click();
        await expect(button(page, "自动")).toBeVisible();
      }
      const before = readFileSync(file(), "utf8");
      if (!inconclusive) {
        world.fixture.script([
          { kind: "tool", name: "ModelInfo", input: {} },
          { kind: "text", text: "在设置里打开模型。" },
        ]);
        const info = await measure(page, world.fixture, "在设置里打开模型。");
        await send(page, "在哪里配置模型？");
        await expect(page.getByText("在设置里打开模型。")).toBeVisible();
        expect(JSON.stringify(world.fixture.requests[1]?.messages)).toContain("workspaceDefault");
        expect(await info.finish(`${route}-info`)).toMatchObject({ main: 2, bash: 0, calls: 1, errors: 0, prompts: 0 });
        expect(readFileSync(file(), "utf8")).toBe(before);
      }
      const offset = world.fixture.requests.length;
      const setup = { protocol: "anthropic", baseURL, credential: "provided", model: "chat-B", profileId: "second", makeDefault: true };
      world.fixture.script([
        { kind: "tool", name: "ConnectModel", input: setup },
        { kind: "text", text: "OK" },
        inconclusive ? { kind: "text", text: "OK" } : { kind: "tool", name: "check_connection", input: {} },
        { kind: "tool", name: "check_connection", input: {} },
        { kind: "text", text: "新连接已保存。" },
      ]);
      const start = performance.now();
      const clock = await measure(page, world.fixture, "新连接已保存。");
      await send(page, `Connect ${baseURL} API_KEY=local-fake-key using chat-B and make it my default`);
      const once = button(page, "允许一次");
      await clock.visible(once);
      const card = page.locator("[data-request-card]");
      await expect(card).toContainText(baseURL);
      await expect(card).toContainText("chat-B");
      await expect(card).toContainText("3 次可能计费");
      if (inconclusive) {
        await expect(card).toContainText("普通工具");
        await expect(card).toContainText("仍会保存");
      }
      await expect(card).toContainText("second");
      await expect(card).toContainText("默认模型");
      await expect(card).not.toContainText("local-fake-key");
      await expect(button(page, "本会话允许")).toHaveCount(0);
      expect(world.fixture.requests).toHaveLength(offset + 1);
      expect(readFileSync(file(), "utf8")).toBe(before);
      await once.click();
      await expect(page.getByText("新连接已保存。")).toBeVisible({ timeout: 15000 });
      const requests = world.fixture.requests.slice(offset);
      expect(requests.map((r) => r.body.model)).toEqual([FIXTURE_MODEL, "chat-B", "chat-B", "chat-B", FIXTURE_MODEL]);
      expect(requests[2]?.body.tools).toMatchObject([{ name: "check_connection" }]);
      expect(requests[2]?.body.tool_choice).toBeUndefined();
      expect(requests[3]?.body.tool_choice).toEqual({ type: "tool", name: "check_connection" });
      const result = JSON.stringify(requests.at(-1)?.messages);
      expect(result).toContain("Saved and read back second");
      if (inconclusive) expect(result).toContain("tools inconclusive");
      const row = await clock.finish(`${route}-connect`, "chat-B");
      expect(row).toMatchObject({ main: 2, reviews: 0, probes: 3, prompts: 1, decisions: 1, errors: 0, bash: 0, calls: 1, retries: 0 });
      expect(settings().model).toBe("second");
      const verified = settings().models.second.discovery.verified;
      expect(verified.forcedTools).toBe(true);
      if (inconclusive) expect(verified).not.toHaveProperty("tools");
      else expect(verified.tools).toBe(true);
      expect(readFileSync(file(), "utf8")).not.toContain("local-fake-key");
      await app.close();
      ({ app, page } = await openProject(world));
      world.fixture.script([{ kind: "text", text: "新服务回复成功。" }]);
      const first = await measure(page, world.fixture, "新服务回复成功。");
      await send(page, "问候新服务");
      await expect(page.getByText("新服务回复成功。")).toBeVisible();
      const firstReplyMs = Math.round(performance.now() - start);
      expect(world.fixture.requests.at(-1)?.body.model).toBe("chat-B");
      expect(world.fixture.requests.at(-1)?.headers["x-api-key"]).toBe("local-fake-key");
      expect(await first.finish(`${route}-first-chat`)).toMatchObject({ main: 1, reviews: 0, bash: 0, prompts: 0 });
      console.log("SETUP", JSON.stringify({ route, firstReplyMs, waitMs: row.waitMs }));
    } finally {
      await app.close();
    }
  });
}

test("retry discovery, cancel a pending request, enter an ID manually and recover from a failed save", async () => {
  test.setTimeout(60000);
  const { page, app } = await openProject(world);
  try {
    await addProvider(page);
    await button(page, "获取模型").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("alert")).toContainText("请填写");
    await button(page, "取消").click();
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("draft-failure-key");
    listing = 401;
    await button(page, "获取模型").click();
    await expect(dialog.getByRole("alert")).toContainText("认证失败");
    for (const [state, label] of [
      [403, "认证失败"],
      [504, "超时"],
      [404, "不支持获取模型列表"],
      [200, "没有返回"],
      ["malformed", "协议不兼容"],
    ] as const) {
      listing = state;
      await button(page, "重试").click();
      await expect(dialog.getByRole("alert")).toContainText(label);
    }
    listing = "pending";
    await button(page, "重试").click();
    await expect(dialog.getByRole("status")).toContainText("正在获取模型列表");
    await button(page, "取消").click();
    await expect.poll(() => cancelled).toBe(true);
    await expect(page.getByPlaceholder("${环境变量名} 或 API Key")).toHaveValue("draft-failure-key");
    await button(page, "手动添加").click();
    await expectIdentityFields(dialog);
    await dialog.getByPlaceholder("例如 deepseek-chat").fill("alias-B");
    await button(page, "完成").click();
    const row = page.locator('[data-model="alias-B"]');
    await expectCompactModel(row);
    expect(await metadata(page, { protocol: "anthropic", baseURL, model: "alias-B" })).toMatchObject({ contextWindow: 32000, contextWindowSource: "estimate" });
    expect(world.fixture.requests).toHaveLength(0);
    world.fixture.script([
      { kind: "text", text: "OK" },
      { kind: "text", text: "No tools" },
      { kind: "text", text: "No tools" },
    ]);
    await row.getByRole("button", { name: "检测" }).click();
    await row.getByRole("button", { name: /连接正常 · \d+ms/ }).click();
    await expect(dialog).toContainText("可以对话");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(world.fixture.requests.map((r) => r.body.model)).toEqual(["alias-B", "alias-B", "alias-B"]);
    await page
      .getByRole("combobox")
      .filter({ has: page.getByRole("option", { name: "自定义认证头" }) })
      .selectOption("header");
    await page.getByLabel("认证头名称").fill("invalid header");
    await page.getByLabel("认证头名称").blur();
    await preview(page);
    await button(page, "确认保存").click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    expect(settings()).toEqual({ autoTitle: false });
    if (existsSync(credentials())) expect(JSON.parse(readFileSync(credentials(), "utf8"))).toEqual({});
    await button(page, "取消").click();
    await expect(row).toBeVisible();
  } finally {
    await app.close();
  }
});

test("a display name survives restart, can be renamed or cleared and never replaces the upstream model or profile ID", async ({ baseURL: _baseURL }, info) => {
  test.setTimeout(60_000);
  const model = "ep-202612270815-abc12";
  const handle = "work";
  const name = "豆包 · 长文";
  const apiKey = "${EASY_AGENT_API_KEY}";
  const deny = ["Bash(git push*)"];
  writeFileSync(file(), JSON.stringify({ autoTitle: false, deny }));
  let { app, page } = await openProject(world, { theme: "light" });
  const row = () => page.locator(`[data-model="${model}"]`);
  const display = () => page.getByRole("dialog").getByLabel("显示名称", { exact: true });
  const save = async (label: string) => {
    await button(page, "完成").click();
    await expect(row().getByText(label || model, { exact: true })).toBeVisible();
    const dialog = await preview(page);
    await expect(dialog).toContainText(handle);
    await button(page, "确认保存").click();
    await expect(dialog).toHaveCount(0, { timeout: 20_000 });
    const config = settings();
    expect(config.deny).toEqual(deny);
    expect(config.model).toBe(handle);
    expect(Object.keys(config.models)).toEqual([handle]);
    expect(config.models[handle]).toMatchObject({ model, apiKey, baseURL });
    expect(config.models[handle].displayName).toBe(label || undefined);
  };
  try {
    await addProvider(page);
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill(apiKey);
    await button(page, "手动添加").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("模型 ID", { exact: true }).fill(model);
    await expect(display()).toHaveValue("");
    await expect(display()).toHaveAttribute("placeholder", model);
    await display().fill(name);
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("model-display-name.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "自定义配置 ID" }).click();
    await dialog.getByLabel(/配置 ID/).fill(handle);
    await save(name);
    await app.close();
    ({ app, page } = await openProject(world, { theme: "light" }));
    const selector = page.getByRole("button", { name: /^选择模型：/ });
    await expect(selector).toHaveText(name);
    await selector.click();
    const search = page.getByPlaceholder("搜索已配置的模型");
    const option = page.getByRole("dialog").getByRole("button", { name: /豆包 · 长文/ });
    await expect(option).toBeVisible();
    if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("model-display-picker.png"), animations: "disabled" });
    for (const query of [name, handle, model]) {
      await search.fill(query);
      await expect(option).toBeVisible();
    }
    await option.click();
    world.fixture.script([{ kind: "text", text: "连接成功。" }]);
    await send(page, "你好");
    await expect(page.getByRole("main").getByText("连接成功。")).toBeVisible({ timeout: 20_000 });
    await expect(button(page, "中断")).toHaveCount(0);
    expect(world.fixture.requests.map((request) => request.body.model)).toEqual([model]);
    expect(JSON.stringify(world.fixture.requests[0]?.body)).not.toContain(name);
    expect(world.fixture.requests[0]?.headers["x-api-key"]).toBe("fixture-token");

    await modelsPage(page);
    await page
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .first()
      .click();
    for (const [before, after] of [
      [name, "豆包 · 写作"],
      ["豆包 · 写作", ""],
    ] as const) {
      await row()
        .getByRole("button", { name: /^编辑 / })
        .click();
      await expect(display()).toHaveValue(before);
      if (before === name) {
        const editor = page.getByRole("dialog");
        await editor.getByRole("button", { name: "使用配置 ID · work" }).click();
        await expect(display()).toHaveValue(handle);
        await expect(editor.getByLabel("模型 ID", { exact: true })).toHaveValue(model);
        if (process.env.CAPTURE_UI === "1") await page.screenshot({ path: info.outputPath("model-display-existing.png"), animations: "disabled" });
      }
      await display().fill(after ? `  ${after}  ` : "");
      await save(after);
    }
    await button(page, "返回对话").click();
    await expect(selector).toHaveText(model);
    expect(world.fixture.requests).toHaveLength(1);
  } finally {
    await app.close();
  }
});

test("catalog defaults survive bulk selection, a manual model ID, and an app restart without explicit capabilities", async () => {
  test.setTimeout(50_000);
  let { app, page } = await openProject(world);
  const qwenFacts = { contextWindow: 131072, contextWindowSource: "catalog", vision: true, sources: { vision: "catalog" } };
  const deepseekFacts = { contextWindow: 128000, contextWindowSource: "catalog" };
  try {
    await modelsPage(page);
    await button(page, "阿里云百炼").click();
    // Without a credential, the picker offers its offline catalog. No external model request.
    await button(page, "获取模型").click();
    const modal = page.getByRole("dialog");
    await expect(modal.getByRole("alert")).toContainText("内置目录");
    await button(page, "全部添加").click();
    await button(page, "完成").click();
    const qwen = page.locator('[data-model="qwen-vl-max"]');
    await expectCompactModel(qwen);
    await expect(qwen.getByText("qwen-vl-max", { exact: true })).toBeVisible();
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("${DASHSCOPE_API_KEY}");
    await preview(page);
    await button(page, "确认保存").click();
    await expect(modal).toHaveCount(0);
    expect(settings().models["qwen-vl-max"].capabilities).toBeUndefined();
    expect(settings().models["qwen-vl-max"].displayName).toBeUndefined();
    expect(await metadata(page, settings().models["qwen-vl-max"])).toMatchObject(qwenFacts);
    const first = settings().model;
    await button(page, "DeepSeek").click();
    const deepseek = page.locator('[data-model="deepseek-chat"]');
    await expectCompactModel(deepseek);
    await deepseek.getByRole("button", { name: /移除/ }).click();
    await button(page, "手动添加").click();
    await modal.getByPlaceholder("例如 deepseek-chat").fill("deepseek-chat");
    await button(page, "完成").click();
    await expectCompactModel(deepseek);
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("${DEEPSEEK_API_KEY}");
    await preview(page);
    await expect(modal).toContainText("默认模型保持不变");
    await button(page, "确认保存").click();
    await expect(modal).toHaveCount(0);
    expect(settings().model).toBe(first);
    expect(settings().models["deepseek-chat"].capabilities).toBeUndefined();
    expect(await metadata(page, settings().models["deepseek-chat"])).toMatchObject(deepseekFacts);
    await app.close();
    ({ app, page } = await openProject(world));
    await modelsPage(page);
    await page.getByRole("button", { name: /阿里云百炼 ON/ }).click();
    await expectCompactModel(page.locator('[data-model="qwen-vl-max"]'));
    expect(await metadata(page, settings().models["qwen-vl-max"])).toMatchObject(qwenFacts);
    await page.getByRole("button", { name: /DeepSeek ON/ }).click();
    await expectCompactModel(page.locator('[data-model="deepseek-chat"]'));
    expect(await metadata(page, settings().models["deepseek-chat"])).toMatchObject(deepseekFacts);
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await app.close();
  }
});

test("narrow windows keep all configured models and actions reachable without showing capability settings", async () => {
  const models = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => {
      const model = `deployment-${i}`;
      return [
        model,
        {
          protocol: "anthropic",
          model,
          baseURL,
          authentication: { type: "none" },
          capabilities: { contextWindow: 1048576, maxOutputTokens: 262144, vision: true, tools: true, reasoning: true },
        },
      ];
    }),
  );
  writeFileSync(file(), JSON.stringify({ model: "deployment-0", models }));
  const { app, page } = await openProject(world, { theme: "light" });
  try {
    await page.setViewportSize({ width: 940, height: 760 });
    await modelsPage(page);
    await page.getByRole("button", { name: /切换服务商/ }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .click();
    const rows = page.locator("[data-model]");
    await expect(rows).toHaveCount(12);
    await expectCompactModel(rows.first());
    await expectCompactModel(rows.last());
    expect(
      await rows.evaluateAll((elements) =>
        elements.every((el) => {
          const name = el.querySelector("span[title]");
          return name && name.clientWidth > 65 && el.clientHeight <= 48 && el.scrollWidth <= el.clientWidth + 1;
        }),
      ),
    ).toBe(true);
    await rows
      .last()
      .getByRole("button", { name: /设为默认模型/ })
      .click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByRole("button", { name: /切换服务商/ })).toHaveCount(0);
    await expect(rows.last().getByText("默认", { exact: true })).toBeVisible();
    await preview(page);
    await button(page, "确认保存").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(settings().model).toBe("deployment-11");
    expect(settings().models).toEqual(models);
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await app.close();
  }
});

test("reselecting a model preserves all profiles sharing the same upstream ID", async () => {
  const connection = { protocol: "anthropic", model: "chat-A", baseURL, authentication: { type: "none" } };
  const profiles = {
    primary: { ...connection, capabilities: { vision: true, contextWindow: 48000 } },
    alternate: { ...connection, maxTokens: 4096, discovery: { verified: { tools: true } } },
  };
  writeFileSync(file(), JSON.stringify({ model: "primary", models: profiles }));
  const { app, page } = await openProject(world);
  try {
    await modelsPage(page);
    await page
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .first()
      .click();
    await button(page, "获取模型").click();
    const choice = page.getByRole("checkbox", { name: "chat-A", exact: true });
    await expect(choice).toBeChecked();
    await choice.uncheck();
    await choice.check();
    await expect(page.getByRole("dialog")).toContainText("已选 1 个");
    await button(page, "完成").click();
    const rows = page.locator('[data-model="chat-A"]');
    await expect(rows).toHaveCount(2);
    await expect(rows.getByText("primary", { exact: true })).toBeVisible();
    await expect(rows.getByText("alternate", { exact: true })).toBeVisible();
    await button(page, "把 alternate 设为默认模型").click();
    await preview(page);
    await button(page, "确认保存").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(settings().model).toBe("alternate");
    expect(settings().models).toEqual(profiles);
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await app.close();
  }
});

test("editing a profile keeps hidden overrides and discovery until the upstream model actually changes", async () => {
  const connection = {
    protocol: "openai-chat",
    baseURL,
    authentication: { type: "none" },
    protocolOptions: { "openai-chat": { promptCacheKey: false } },
  };
  const profile = {
    ...connection,
    model: "deployment-A",
    capabilities: { contextWindow: 48000, vision: false, reasoning: true, tools: true, maxOutputTokens: 8192 },
    discovery: { declared: { contextWindow: 64000, vision: true }, verified: { tools: true, forcedTools: false } },
    maxTokens: 4096,
  };
  const harnesses = { default: { reasoning: { budgetTokens: 2000 } } };
  writeFileSync(file(), JSON.stringify({ autoTitle: false, harnesses, model: "legacy", models: { legacy: profile } }));
  const { app, page } = await openProject(world);
  try {
    await modelsPage(page);
    await expect(page.getByText("推理预算", { exact: true })).toHaveCount(0);
    await page
      .getByRole("button", { name: /127\.0\.0\.1/ })
      .first()
      .click();
    const row = page.locator('[data-model="deployment-A"]');
    await expectCompactModel(row);
    await button(page, "高级设置").click();
    await expect(page.getByText("自定义请求头", { exact: true })).toBeVisible();
    await expect(page.getByText("发送 prompt_cache_key")).toHaveCount(0);
    await expect(button(page, "查看写入的配置")).toHaveCount(0);
    await row.getByRole("button", { name: /^编辑 / }).click();
    const dialog = page.getByRole("dialog");
    await expectIdentityFields(dialog);
    await dialog.getByLabel("模型 ID", { exact: true }).fill("temporary");
    await dialog.getByLabel("模型 ID", { exact: true }).fill("  deployment-A  ");
    await dialog.getByLabel(/配置 ID/).fill("renamed");
    await button(page, "完成").click();
    await preview(page);
    await expect(dialog).toContainText("renamed");
    await button(page, "确认保存").click();
    await expect(dialog).toHaveCount(0);
    expect(settings().model).toBe("renamed");
    expect(settings().models).toEqual({ renamed: profile });
    expect(settings().harnesses).toEqual(harnesses);
    expect(await metadata(page, "renamed")).toMatchObject({
      contextWindow: 48000,
      contextWindowSource: "profile",
      reasoning: true,
      vision: false,
      forcedTools: false,
      sources: { vision: "profile", forcedTools: "verified" },
    });
    await expectCompactModel(row);
    await row.getByRole("button", { name: /^编辑 / }).click();
    await dialog.getByLabel("模型 ID", { exact: true }).fill("deployment-B");
    await button(page, "完成").click();
    await preview(page);
    await button(page, "确认保存").click();
    await expect(dialog).toHaveCount(0);
    await expectCompactModel(page.locator('[data-model="deployment-B"]'));
    expect(settings().models).toEqual({ renamed: { ...connection, model: "deployment-B" } });
    expect(settings().harnesses).toEqual(harnesses);
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await app.close();
  }
});

test("an implicit local profile cannot leak into global settings, and a higher priority default stays visible", async () => {
  test.setTimeout(50000);
  mkdirSync(join(world.project, ".easy-agent"), { recursive: true });
  writeFileSync(
    join(world.home, ".easy-agent", "state.json"),
    JSON.stringify({ version: 1, prefs: {}, projects: { [trustKey(world.project)]: { trusted: true } } }),
  );
  const localFile = join(world.project, ".easy-agent", "settings.local.json");
  const local = { models: { "local-a": { model: "local-a", protocol: "anthropic", baseURL, authentication: { type: "none" } } } };
  writeFileSync(localFile, JSON.stringify(local));
  let { app, page } = await openProject(world);
  try {
    await modelsPage(page);
    await button(page, "DeepSeek").click();
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("${DEEPSEEK_API_KEY}");
    const modal = await preview(page);
    await expect(modal.getByRole("alert")).toContainText("local-a");
    await expect(button(page, "确认保存")).toBeDisabled();
    expect(settings()).toEqual({ autoTitle: false });
    await button(page, "取消").click();
    await page
      .locator('[data-model="deepseek-chat"]')
      .getByRole("button", { name: /设为默认模型/ })
      .click();
    await preview(page);
    await expect(modal).toContainText("默认模型将从 local-a 改为 deepseek-v3.2");
    await button(page, "确认保存").click();
    await expect(modal).toHaveCount(0);
    expect(settings().model).toBe("deepseek-v3.2");
    expect(JSON.parse(readFileSync(localFile, "utf8"))).toEqual(local);
    await app.close();
    writeFileSync(localFile, JSON.stringify({ ...local, model: "local-a" }));
    ({ app, page } = await openProject(world));
    await modelsPage(page);
    await page.getByRole("button", { name: /DeepSeek ON/ }).click();
    await page
      .locator('[data-model="deepseek-reasoner"]')
      .getByRole("button", { name: /设为默认模型/ })
      .click();
    const next = await preview(page);
    await expect(next).toContainText("默认模型保持不变 · local-a");
    await expect(next).toContainText("这份配置的默认模型将设为「deepseek-reasoner」");
    await button(page, "确认保存").click();
    await expect(next).toHaveCount(0);
    expect(settings().model).toBe("deepseek-reasoner");
    expect(JSON.parse(readFileSync(localFile, "utf8")).model).toBe("local-a");
  } finally {
    await app.close();
  }
});
