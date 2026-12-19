import type { RequestDiff, SessionContext } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";
import type { HarnessTab } from "../agents/model";

export type ContextData = SessionContext;
export type ComparisonData = RequestDiff;
export interface ConfigureTarget {
  tab: HarnessTab;
  row?: string;
}

export const GROUP_COLORS: Record<string, string> = {
  system: "#8b8b94",
  tools: "#a78bfa",
  mcp: "#60a5fa",
  skills: "#f5a524",
  plugins: "#f472b6",
  rules: "#34d399",
  messages: "var(--accent)",
  request: "#8b8b94",
};

/** A context group's name; one the client doesn't know is shown by its ID. */
export function groupLabel(id: string): string {
  const labels: Record<string, string> = {
    system: t("系统提示词"),
    tools: t("内置工具"),
    mcp: "MCP",
    skills: t("技能"),
    plugins: t("插件"),
    rules: t("规则"),
    messages: t("对话消息"),
    request: t("请求封装"),
  };
  return labels[id] ?? id;
}

function componentLabel(name: string): string | undefined {
  const labels: Record<string, string> = {
    identity: t("身份"),
    instructions: t("基础指令"),
    output_style: t("输出风格"),
    language: t("回复语言"),
    environment: t("环境信息"),
    agent_md: t("规则文件"),
    memory: t("项目记忆"),
    session_instructions: t("会话指令"),
    skills: t("技能清单说明"),
    agents: t("子 Agent 清单"),
    team: t("Agent 团队"),
    user_input: t("用户输入"),
    user: t("用户输入"),
    assistant: t("模型回复"),
    tool_result: t("工具结果"),
    tool_results: t("工具结果"),
    command: t("命令"),
    skill_body: t("技能正文"),
    plan_attachment: t("计划附件"),
    background_notification: t("后台通知"),
    team_message: t("团队消息"),
    context_update: t("上下文更新"),
    hook_output: t("Hook 输出"),
    compaction_summary: t("压缩摘要"),
    deferred_tools: t("延迟工具列表"),
    meta: t("隐藏提示"),
    envelope: t("模型与请求参数"),
    framing: t("JSON 结构"),
    marker: t("缓存边界"),
  };
  return labels[name];
}

function sourceLabel(source: string): string | undefined {
  const labels: Record<string, string> = {
    "built-in": t("内置"),
    builtin: t("内置"),
    user: t("全局"),
    project: t("项目"),
    local: t("本机"),
    plugin: tc("插件", "one"),
    policy: t("策略"),
    sdk: "SDK",
  };
  return labels[source];
}

export const number = (n: number) => n.toLocaleString("en-US");
export const delta = (n: number) => `${n > 0 ? "+" : ""}${number(n)}`;
export const partName = (part: string) =>
  ({ system: t("系统提示词"), tools: t("工具定义"), messages: tc("消息", "many"), request: t("请求封装") })[part] ?? part;

export function componentName(id: string): string {
  const [kind, ...rest] = id.split(":");
  const name = rest.join(":");
  if (kind === "skill" || kind === "agent") return `${kind === "skill" ? "/" : ""}${rest.slice(1).join(":")}`;
  if (kind === "rule") return name === "memory" ? "MEMORY.md" : name.split(/[\\/]/).at(-1) || name;
  return componentLabel(name) ?? name;
}
export function componentSource(id: string, item?: { source?: string; pluginId?: string }): string {
  const [kind, source] = id.split(":");
  const origin = kind === "skill" || kind === "agent" ? source : item?.source;
  if (kind === "rule") return id.slice(5) === "memory" ? `${t("项目记忆")} · MEMORY.md` : id.slice(5);
  if (kind === "message") return t("对话 · {name}", { name: componentName(id) });
  return [sourceLabel(origin ?? "") ?? origin ?? partName(kind === "tool" ? "tools" : kind === "request" ? "request" : "system"), item?.pluginId]
    .filter(Boolean)
    .join(" · ");
}

/** Resolve switches from stable component IDs, never translated display labels. */
export function configureTarget(id: string, category?: string | null, item?: string | null): ConfigureTarget | undefined {
  const [kind, ...rest] = id.split(":");
  const name = rest.join(":");
  if (kind === "skill") return { tab: "tools", row: `skills:${rest.slice(1).join(":")}` };
  if (kind === "agent") return { tab: "agents", row: `agents:${rest.slice(1).join(":")}` };
  if (kind === "rule") return name === "memory" ? { tab: "context", row: "context.memory" } : { tab: "context", row: `rules:${name}` };
  if (kind === "context_source")
    return { tab: "context", row: `context.${({ agent_md: "agentMd", git_status: "gitStatus" } as Record<string, string>)[name] ?? name}` };
  if (kind === "tool") {
    if (name.startsWith("mcp__")) return { tab: "extensions", row: `mcpServers:${name.slice(5).split("__")[0]}` };
    return { tab: "tools", row: `tools:${name}` };
  }
  if (kind === "prompt_section") return { tab: "prompt", row: name === "identity" || name === "instructions" ? `prompt.${name}` : `prompt_section:${name}` };
  if (kind === "prompt" && name === "marker") return { tab: "features", row: "features.promptCaching" };
  if (kind === "message") {
    if (name === "skill_body") return { tab: "tools" };
    if (name === "hook_output") return { tab: "extensions", row: "hooks.enabled" };
    if (name === "compaction_summary") return { tab: "context", row: "compaction.auto" };
    if (name === "deferred_tools") return { tab: "features", row: "features.toolSearch" };
    if (name === "context_update") return { tab: "context" };
    return undefined;
  }
  if (category === "plugins") return { tab: "extensions", row: `plugins:${item}` };
  return undefined;
}
