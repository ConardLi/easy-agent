import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { PNG } from "pngjs";
import { createAgentWorld, openProject, send, trustKey, type AgentWorld } from "../helpers/agent";

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
let world: AgentWorld;
test.beforeEach(async () => {
  world = await createAgentWorld();
  mkdirSync(join(world.project, "outputs"));
  writeFileSync(join(world.project, "outputs", "静态 预览.png"), pixel);
});
test.afterEach(async () => world.fixture.close());

test("reading a large PNG keeps the image in the next request without a compaction round trip", async () => {
  const file = join(world.project, "outputs", "预览.png");
  // Uncompressed pixels exceed the fixture's 200k context if counted as base64 text.
  const bytes = PNG.sync.write(new PNG({ width: 320, height: 320, fill: true }), { deflateLevel: 0 });
  expect(bytes.length).toBeGreaterThan(400_000);
  writeFileSync(file, bytes);
  world.fixture.script([
    { kind: "tool", name: "Read", input: { file_path: file } },
    { kind: "text", text: "已核对预览。" },
  ]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "核对图片");
    await expect(page.getByText("已核对预览。")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/CompactBoundary|上下文已自动压缩/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /读取.*预览.png/ })).toContainText("图片");
    expect(world.fixture.requests).toHaveLength(2);
    expect(JSON.stringify(world.fixture.requests[1]?.messages).includes(bytes.toString("base64"))).toBe(true);
  } finally {
    await app.close();
  }
});

test("an image-only turn shows one thumbnail, local Markdown renders through the workspace and previews open in-place", async () => {
  writeFileSync(
    join(world.home, ".easy-agent", "state.json"),
    JSON.stringify({ version: 1, prefs: {}, projects: { [trustKey(world.project)]: { trusted: true } } }),
  );
  const svg = join(world.project, "outputs", "动画.svg");
  writeFileSync(svg, '<svg width="32" height="16" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="12"/></svg>');
  const reply = ["![静态预览](outputs/静态%20预览.png)", "![找不到](outputs/missing.png)", `[查看动画](${pathToFileURL(svg).href})`].join("\n\n");
  world.fixture.script([{ kind: "text", text: reply }]);
  const { app, page } = await openProject(world);
  try {
    await page.getByLabel("选择图片").setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: pixel });
    await expect(page.getByRole("button", { name: "移除附件" })).toBeAttached();
    await page.getByRole("textbox", { name: "消息" }).press("Enter");
    await expect(page.getByRole("button", { name: "查看动画" })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "中断" })).toHaveCount(0);
    const thumbnail = page.getByRole("img", { name: "图片", exact: true });
    await expect(thumbnail).toHaveJSProperty("naturalWidth", 1);
    await expect(page.getByText(/Image attached|\[Image #\d+\]/)).toHaveCount(0);
    const image = page.getByRole("img", { name: "静态预览" });
    await expect(image).toHaveJSProperty("naturalWidth", 1);
    await expect(image).toHaveAttribute("src", /^blob:/);
    await expect(page.getByText("无法预览此文件")).toBeVisible();
    writeFileSync(join(world.project, "outputs", "missing.png"), pixel);
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByRole("img", { name: "找不到" })).toHaveJSProperty("naturalWidth", 1);
    await image.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("img")).toHaveJSProperty("naturalWidth", 1);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "查看动画" }).click();
    await expect(dialog.getByRole("img")).toHaveJSProperty("naturalWidth", 32);
    await expect(dialog.getByRole("img")).toHaveAttribute("src", /^blob:/);
  } finally {
    await app.close();
  }
});

test("an untrusted workspace cannot read a local image through the preview bridge", async () => {
  const path = "outputs/静态%20预览.png";
  world.fixture.script([{ kind: "text", text: `![静态预览](${path})` }]);
  const { app, page } = await openProject(world);
  try {
    await send(page, "show preview");
    await expect(page.getByText("无法预览此文件")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("img", { name: "静态预览" })).toHaveCount(0);
    const result = await page.evaluate(async (source) => {
      const { activeId } = await window.easyAgent.workspaces.get();
      return activeId && window.easyAgent.workspaces.media(activeId, source);
    }, path);
    expect(result).toBeNull();
  } finally {
    await app.close();
  }
});
