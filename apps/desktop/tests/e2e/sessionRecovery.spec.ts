import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { type AgentWorld, createAgentWorld, send, sessionRow } from "../helpers/agent";
import { seedSessionRecovery } from "../helpers/sessionRecovery";

let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
});
test.afterEach(async () => {
  await world.fixture.close();
});

test("startup asks for a model, preserves the conversation, and remembers the explicit choice", async ({ baseURL: _baseURL }, info) => {
  const seeded = seedSessionRecovery(world);
  const first = await seeded.launch();
  try {
    const dialog = first.page.getByRole("dialog", { name: "选择模型后继续会话" });
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText("gpt5-M", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("combobox")).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "恢复会话", exact: true })).toBeDisabled();
    expect(readFileSync(seeded.transcript, "utf8")).toBe(seeded.original);
    expect(world.fixture.requests).toHaveLength(0);
    await dialog.screenshot({ path: info.outputPath("resume-model-light.png"), animations: "disabled" });
    await dialog.getByLabel("继续使用的模型").selectOption("fixture-model");
    await dialog.getByRole("button", { name: "恢复会话", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(first.page.getByText("历史消息仍然保留。", { exact: true })).toBeVisible();
    expect(readFileSync(seeded.transcript, "utf8").startsWith(seeded.original)).toBe(true);
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await first.app.close();
  }
  const second = await seeded.launch();
  try {
    await expect(second.page.getByText("历史消息仍然保留。", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(second.page.getByRole("dialog")).toHaveCount(0);
    world.fixture.script([{ kind: "text", text: "可以继续这段对话。" }]);
    await send(second.page, "继续");
    await expect(second.page.getByText("可以继续这段对话。", { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(world.fixture.requests).toHaveLength(1);
  } finally {
    await second.app.close();
  }
});

test("cancel preserves the transcript; a fresh session clears the automatic recovery pointer", async () => {
  const seeded = seedSessionRecovery(world);
  const first = await seeded.launch();
  try {
    const dialog = first.page.getByRole("dialog");
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(readFileSync(seeded.transcript, "utf8")).toBe(seeded.original);
    await sessionRow(first.page, "检查这个项目").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => JSON.parse(readFileSync(join(seeded.userData, "workspaces.json"), "utf8")).workspaces[0].lastSessionId).toBeNull();
    expect(readFileSync(seeded.transcript, "utf8")).toBe(seeded.original);
  } finally {
    await first.app.close();
  }
  const second = await seeded.launch();
  try {
    await expect(sessionRow(second.page, "检查这个项目")).toBeVisible({ timeout: 20_000 });
    await expect(second.page.getByRole("dialog")).toHaveCount(0);
    await sessionRow(second.page, "检查这个项目").click();
    await expect(second.page.getByRole("dialog", { name: "选择模型后继续会话" })).toBeVisible();
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await second.app.close();
  }
});

test("no configured models leads to settings and returns to recovery with the newly configured model", async () => {
  const seeded = seedSessionRecovery(world);
  const config = join(world.home, ".easy-agent", "settings.json");
  const saved = readFileSync(config, "utf8");
  writeFileSync(config, "{}");
  const { app, page } = await seeded.launch();
  try {
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("还没有可用的模型配置。添加模型后，返回这里继续恢复。")).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole("button", { name: "去配置模型", exact: true }).click();
    await expect(page.getByRole("heading", { name: "默认模型", exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    writeFileSync(config, saved);
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await expect(dialog.getByRole("combobox")).toBeVisible();
    await dialog.getByRole("combobox").selectOption("fixture-model");
    await dialog.getByRole("button", { name: "恢复会话", exact: true }).click();
    await expect(page.getByText("历史消息仍然保留。", { exact: true })).toBeVisible();
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await app.close();
  }
});

test("a profile removed while choosing can be refreshed and retried without changing history", async () => {
  const seeded = seedSessionRecovery(world);
  const config = join(world.home, ".easy-agent", "settings.json");
  const saved = JSON.parse(readFileSync(config, "utf8"));
  const { app, page } = await seeded.launch();
  try {
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("combobox")).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole("combobox").selectOption("fixture-model");
    writeFileSync(config, JSON.stringify({ ...saved, model: "replacement", models: { replacement: saved.models["fixture-model"] } }));
    await dialog.getByRole("button", { name: "恢复会话", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("这个模型配置已不可用");
    expect(readFileSync(seeded.transcript, "utf8")).toBe(seeded.original);
    await dialog.getByRole("button", { name: "刷新模型列表", exact: true }).click();
    await expect(dialog.getByRole("combobox")).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "恢复会话", exact: true })).toBeDisabled();
    await dialog.getByRole("combobox").selectOption("replacement");
    await dialog.getByRole("button", { name: "恢复会话", exact: true }).click();
    await expect(page.getByText("历史消息仍然保留。", { exact: true })).toBeVisible();
    expect(world.fixture.requests).toHaveLength(0);
  } finally {
    await app.close();
  }
});
