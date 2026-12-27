import { measure, serviceMs } from "../helpers/interactionMetrics";
import { fixtureProfile, FIXTURE_MODEL } from "../../../../src/scripts/fixtures/anthropicFixture";
import { unlinkSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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
    await dialog.getByRole("checkbox", { name: "chat-B" }).check();
    await button(page, "完成").click();
    const row = page.locator('[data-model="chat-B"]');
    await expect(row).toContainText("服务商声明");
    world.fixture.script([
      { kind: "text", text: "OK" },
      { kind: "tool", name: "check_connection", input: {} },
      { kind: "tool", name: "check_connection", input: {} },
    ]);
    await row.getByRole("button", { name: "检测" }).click();
    await expect(row.getByText("已验证", { exact: true })).toHaveCount(3);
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
    const chat = await measure(page, world.fixture);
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
    await expect(restored.locator("summary")).toContainText(/64.?000 上下文 · 服务商声明/);
    await restored.locator("summary").click();
    await expect(restored.locator("dl")).toContainText("支持 · 已验证");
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
        const info = await measure(page, world.fixture);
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
      const clock = await measure(page, world.fixture);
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
      const first = await measure(page, world.fixture);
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
    await expect(dialog.getByText("视觉")).toHaveCount(0);
    await dialog.getByPlaceholder("例如 deepseek-chat").fill("alias-B");
    await button(page, "完成").click();
    const row = page.locator('[data-model="alias-B"]');
    await expect(row.locator("summary")).toContainText(/32.?000 上下文 · 估算/);
    world.fixture.script([
      { kind: "text", text: "OK" },
      { kind: "text", text: "No tools" },
      { kind: "text", text: "No tools" },
    ]);
    await row.getByRole("button", { name: "检测" }).click();
    await expect(row).toContainText("可以对话");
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

test("catalog defaults survive bulk selection, a manual model ID, and an app restart without explicit capabilities", async () => {
  test.setTimeout(50_000);
  let { app, page } = await openProject(world);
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
    await expect(qwen.locator("summary")).toContainText(/131.?072 上下文 · 内置目录/);
    await expect(qwen.locator("summary")).toContainText("视觉");
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("${DASHSCOPE_API_KEY}");
    await preview(page);
    await button(page, "确认保存").click();
    await expect(modal).toHaveCount(0);
    expect(settings().models["qwen-vl-max"].capabilities).toBeUndefined();
    const first = settings().model;
    await button(page, "DeepSeek").click();
    const deepseek = page.locator('[data-model="deepseek-chat"]');
    await expect(deepseek.locator("summary")).toContainText(/128.?000 上下文 · 内置目录/);
    await deepseek.getByRole("button", { name: /移除/ }).click();
    await button(page, "手动添加").click();
    await modal.getByPlaceholder("例如 deepseek-chat").fill("deepseek-chat");
    await button(page, "完成").click();
    await expect(deepseek.locator("summary")).toContainText(/128.?000 上下文 · 内置目录/);
    await page.getByPlaceholder("${环境变量名} 或 API Key").fill("${DEEPSEEK_API_KEY}");
    await preview(page);
    await expect(modal).toContainText("默认模型保持不变");
    await button(page, "确认保存").click();
    await expect(modal).toHaveCount(0);
    expect(settings().model).toBe(first);
    expect(settings().models["deepseek-chat"].capabilities).toBeUndefined();
    await app.close();
    ({ app, page } = await openProject(world));
    await modelsPage(page);
    await page.getByRole("button", { name: /阿里云百炼 ON/ }).click();
    await expect(page.locator('[data-model="qwen-vl-max"] summary')).toContainText(/131.?072 上下文 · 内置目录.*视觉/);
    await page.getByRole("button", { name: /DeepSeek ON/ }).click();
    await expect(page.locator('[data-model="deepseek-chat"] summary')).toContainText(/128.?000 上下文 · 内置目录/);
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
