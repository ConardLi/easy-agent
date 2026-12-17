import { expect, test } from "@playwright/test";
import { getLocale, localeFromSystem, resolveLocale, setLocale, t, tc, tParts } from "../../src/shared/i18n";
import { en } from "../../src/shared/locales/en";

test.afterEach(() => setLocale("zh-CN"));

test("Chinese is the source text, with its placeholders filled in", () => {
  expect(getLocale()).toBe("zh-CN");
  expect(t("新建会话")).toBe("新建会话");
  expect(t("{file} 不是 JSON 文件", { file: "a.txt" })).toBe("a.txt 不是 JSON 文件");
  expect(t("{count} 分钟前", { count: 3 })).toBe("3 分钟前");
});

test("English comes from the catalog", () => {
  setLocale("en");
  expect(t("新建会话")).toBe("New session");
  expect(t("{file} 不是 JSON 文件", { file: "a.txt" })).toBe("a.txt isn't a JSON file");
  expect(t("Agent 进程意外退出（{detail}）", { detail: "exit code 1" })).toBe("The Agent process exited unexpectedly (exit code 1)");
});

test("function entries pick English plurals", () => {
  setLocale("en");
  expect(t("{count} 小时前", { count: 1 })).toBe("1 hour ago");
  expect(t("{count} 小时前", { count: 5 })).toBe("5 hours ago");
  expect(t("{count} 天前", { count: 2 })).toBe("2 days ago");
});

test("a context picks different English for the same Chinese", () => {
  expect(tc("关闭", "off")).toBe("关闭");
  setLocale("en");
  expect(t("关闭")).toBe("Close");
  expect(tc("关闭", "off")).toBe("Off");
  expect(tc("没有英文的文字", "off")).toBe("没有英文的文字");
});

test("text without an English entry falls back to the source", () => {
  setLocale("en");
  expect(t("没有英文的文字")).toBe("没有英文的文字");
  expect(t("没有英文的 {name}", { name: "x" })).toBe("没有英文的 x");
});

test("missing values and environment variable references stay as written", () => {
  expect(t("{file} 不是 JSON 文件")).toBe("{file} 不是 JSON 文件");
  expect(t("{a} 和 {b}", { a: 1 })).toBe("1 和 {b}");
  setLocale("en");
  expect(t("系统钥匙串不可用，请改用 ${环境变量名} 引用密钥", {})).toContain("${VARIABLE_NAME}");
});

test("every English entry is a string or a function of the values", () => {
  for (const [source, message] of Object.entries(en)) {
    expect(typeof message === "string" || typeof message === "function", source).toBe(true);
    if (typeof message === "function") expect(typeof message({ count: 2 }), source).toBe("string");
  }
});

test("tParts splits around values that are not text", () => {
  const node = { element: true };
  expect(tParts("在 {name} 里工作", { name: node })).toEqual(["在 ", node, " 里工作"]);
  expect(tParts("{count} 分钟前", { count: 4 })).toEqual(["4 分钟前"]);
  setLocale("en");
  expect(tParts("{file} 不是 JSON 文件", { file: node })).toEqual([node, " isn't a JSON file"]);
});

test("the system language decides between Chinese and English", () => {
  expect(localeFromSystem(["zh-Hans-CN"])).toBe("zh-CN");
  expect(localeFromSystem(["zh-TW", "en-US"])).toBe("zh-CN");
  expect(localeFromSystem(["zh"])).toBe("zh-CN");
  expect(localeFromSystem(["en-US", "zh-CN"])).toBe("en");
  expect(localeFromSystem(["fr-FR", "zh-CN"])).toBe("zh-CN");
  expect(localeFromSystem(["fr-FR", "de"])).toBe("en");
  expect(localeFromSystem([])).toBe("en");
  expect(resolveLocale("system", "en")).toBe("en");
  expect(resolveLocale("zh-CN", "en")).toBe("zh-CN");
  expect(resolveLocale("en", "zh-CN")).toBe("en");
});
