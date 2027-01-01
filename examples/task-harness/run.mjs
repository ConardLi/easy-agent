#!/usr/bin/env node
/** Pick a recipe once, before opening a runtime. The prompt never selects arbitrary files or code. */
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

/**
 * A transparent starting point for a host that knows only the first user message.
 * @param {string} prompt
 */
export function chooseRecipe(prompt) {
  const text = prompt.normalize("NFKC").trim();
  // A file extension can name an input or an existing command. Require
  // evidence of software work before treating it as the thing to change.
  const development =
    /\b(?:refactor\w*|debug\w*|codebase|unit tests?|compile[rs]?|implement(?:ing)?|bugfix|npm (?:run |test)|node --test|pytest)\b|重构|单元测试|编译|调试|修复缺陷|源码|代码库|(?:实现|修改|修复|检查|优化|解释|审查|编写)(?:这段|这个)?(?:代码(?!块)|函数|接口)/iu;
  const codeTarget =
    /\b(?:implementation|source code|tests?|function|method|bug|api|typescript|javascript|python)\b|\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp)\b|\b\w+\([^()\n]{0,80}\)|函数|接口|程序/iu;
  const modification =
    /\b(?:add|fix|replace|extend|repair|update|rewrite|optimize|change|migrate|support|explain)\b|修改|修复|更新|替换|扩展|调整|迁移|优化|解释/iu;
  if (development.test(text) || (modification.test(text) && codeTarget.test(text))) return "maintenance";
  if (
    /\b(?:analy[sz]\w*|evidence|sources?|citations?|compare|reconcile|eligib\w*|audit\w*|rank\w*|summari[sz]\w*|dataset|records?|reports?|calculate|recommend\w*|survey|polic(?:y|ies)|invoice\w*|csv)\b|分析|核对|校对|证据|资料|记录|引文|引用|汇总|报告|数据|计算|统计|对比|比较|筛选|排序|推荐|依据|规则|审批|判断|归档|核实/iu.test(
      text,
    )
  )
    return "evidence";
  if (
    /\b(?:rename|move|list|copy|sort|format|convert|create|organize|extract)\b|移动|重命名|列出|复制|转换|创建|整理|提取|格式化/iu.test(
      text,
    )
  )
    return "direct";
  return "default";
}

/** @param {string[]} args */
async function main(args) {
  const { values, positionals } = parseArgs({
    args,
    options: { profile: { type: "string" }, run: { type: "boolean" } },
    allowPositionals: true,
  });
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw new Error("Pass a non-empty request. Use --run to actually send it.");
  const name = values.profile ?? chooseRecipe(prompt);
  if (!["default", "direct", "evidence", "maintenance"].includes(name)) throw new Error("Unknown profile");
  const harness =
    name === "default"
      ? { name }
      : { spec: JSON.parse(await readFile(new URL("./" + name + ".json", import.meta.url), "utf8")) };
  if (!values.run) {
    console.log(name);
    return;
  }
  const { createAgentRuntime } = await import("eagent/sdk");
  const runtime = await createAgentRuntime({ cwd: process.cwd(), harness });
  try {
    process.stderr.write("[profile] " + name + " " + (await runtime.getHarness()).hash + "\n");
    const session = await runtime.createSession({
      persist: false,
      // There is no frontend to respond to questions or plan approvals.
      interactions: [],
      handlers: {
        permission(request) {
          process.stderr.write("[confirmation declined] " + request.toolName + "\n");
          return { decision: "deny" };
        },
      },
    });
    try {
      session.subscribe((event) => {
        if (event.type === "text_delta") process.stdout.write(event.text);
      });
      const result = await session.send(prompt);
      process.stderr.write("\n[stopped: " + result.reason + "]\n");
      if (result.reason !== "completed") process.exitCode = 1;
    } finally {
      await session.close();
    }
  } finally {
    await runtime.dispose();
  }
}

// argv can contain a symlinked directory even when the module URL is canonical.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(new URL(import.meta.url))) {
  await main(process.argv.slice(2));
}
