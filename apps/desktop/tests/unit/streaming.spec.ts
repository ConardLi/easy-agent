import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { BURST_MS, type MarkdownTree, stableEnd, TextPacer } from "../../src/renderer/features/session/streaming";

test("a burst starts immediately and advances by whole graphemes up to a bounded deadline", () => {
  const characters = ["你", "好", "👩🏽‍💻", "e\u0301", "🇨🇳", "。", "a", "b"];
  const text = characters.join("");
  const boundaries = characters.map((_, i) => characters.slice(0, i + 1).join("").length);
  let shown = 0;
  let paints = 0;
  const pacer = new TextPacer();
  for (let elapsed = 0; elapsed < BURST_MS && shown < text.length; elapsed += 16) {
    const next = pacer.reveal(text, elapsed);
    if (elapsed === 0) expect(next).toBeGreaterThan(0);
    if (next === shown) continue;
    expect(next).toBeGreaterThan(shown);
    expect(boundaries).toContain(next);
    paints++;
    shown = next;
  }
  expect(paints).toBeGreaterThan(1);
  expect(shown).toBe(text.length);
  expect(new TextPacer().reveal("好", 0)).toBe(1);
});

test("high refresh rates skip redundant paints and big or overdue batches catch up", () => {
  const text = "内容".repeat(3000);
  const pacer = new TextPacer();
  expect(pacer.reveal("下一段文字", 0)).toBe(1);
  expect(pacer.reveal("下一段文字", 8)).toBe(1);
  expect(pacer.reveal("下一段文字", BURST_MS)).toBe(5);
  expect(pacer.reveal(text, 300)).toBe(text.length);
  expect(pacer.reveal(text + "内容".repeat(50), 340)).toBe(text.length + 100);
  expect(pacer.reveal(text + "内容".repeat(100), 380, 5800)).toBeLessThan(text.length + 200);
  expect(pacer.reveal("替换", 381, 0, true)).toBe(2);
});

test("overlapping arrivals retain separate deadlines and avoid a jump on the previous deadline", () => {
  const pacer = new TextPacer();
  const first = "字".repeat(24);
  let prior = 0;
  for (let t = 0; t <= 400; t += 16) {
    const end = pacer.reveal(t < 160 ? first : first + first, t);
    expect(end - prior).toBeLessThanOrEqual(5);
    if (t === 208) {
      expect(end).toBeGreaterThanOrEqual(24);
      expect(end).toBeLessThan(36);
    }
    prior = end;
  }
  expect(prior).toBe(48);
});

test("the preview never splits a heading marker or short formatted phrase already in the buffer", () => {
  const pacer = new TextPacer();
  const text = "### 第一节\n\n这是一段**重点**和`code`。";
  for (let t = 0; t <= BURST_MS; t += 16) {
    const preview = text.slice(0, pacer.reveal(text, t));
    expect(preview).toContain("### 第");
    expect(preview.replace("**重点**", "").replace("`code`", "")).not.toMatch(/[*`]/);
  }
});

// Use the production parser, including GFM. The observer runs on its own parse.
function parse(text: string) {
  let end = 0;
  const inspect = () => (tree: MarkdownTree) => {
    end = stableEnd(text, tree);
  };
  const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, inspect] }, text));
  return { html, end };
}

test("blank lines in lists and code stay together and leading spaces on a following block survive", () => {
  const long = "一段文字。".repeat(100);
  expect(parse(`- ${long}\n\n  第二段\n\n- 尾项\n`).end).toBe(0);
  expect(parse(`~~~js\n${long}\n\ncode\n~~~\n`).end).toBe(0);
  expect(parse(`    ${long}\n\n2. Part two\n3. Part three\n`).end).toBe(0);
  const prefix = `${long}\r\n\r\n`;
  const suffix = "    indented code\r\n";
  const document = parse(prefix + suffix);
  expect(document.end).toBe(prefix.length);
  expect([parse(prefix).html, parse(suffix).html].join("\n")).toBe(document.html);
});

test("incremental Markdown matches a full parse at each update with bounded work for completed paragraphs", () => {
  const frozen: string[] = [];
  let text = "";
  let start = 0;
  let fullChars = 0;
  let incrementalChars = 0;
  for (let i = 0; i < 48; i++) {
    text += `## 标题 ${i}\n\n${"这是**逐步生成**的文字。".repeat(6)}\n\n| a | b |\n|---|---|\n| ${i} | √ |\n\n`;
    const active = text.slice(start);
    const { html, end } = parse(active);
    expect([...frozen, html].join("\n")).toBe(parse(text).html);
    fullChars += text.length;
    incrementalChars += active.length;
    if (!end) continue;
    frozen.push(parse(active.slice(0, end)).html);
    incrementalChars += end;
    start += end;
  }
  expect(incrementalChars).toBeLessThan(fullChars / 4);
  console.log("STREAM_MARKDOWN", JSON.stringify({ fullChars, incrementalChars }));
});
