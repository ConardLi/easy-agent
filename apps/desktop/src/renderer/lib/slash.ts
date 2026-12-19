/**
 * What `/` offers in the composer.
 *
 * Only things that go to the Agent as a message are listed: skills, custom
 * commands (`.easy-agent/commands/`, plugins), and the two built-ins that run
 * a model turn. Everything else the CLI does with a slash command has a
 * control in the window; typing its old name still works and jumps there
 * (`/model` opens the model picker). A bare `/` lists those too, after the
 * skills and commands, so everything `/` can do is visible from the start.
 */

import type { RuntimeCapabilities, RuntimeInventory } from "../../shared/agent";
import { t, tc } from "../../shared/i18n";
import { MOD, SHIFT, shortcut } from "./platform";
import { scopeLabel } from "./scopes";

export type SlashGroup = "skill" | "command" | "agent" | "action";

export interface SlashEntry {
  group: SlashGroup;
  name: string;
  description: string;
  /** Argument hint. Entries with one are inserted for the user to finish. */
  args?: string;
  source?: string;
  /** For `action` entries: what opens instead of sending text. */
  action?: UiAction;
  aliases?: string[];
}

export type UiAction =
  | "model"
  | "effort"
  | "plan"
  | "auto"
  | "context"
  | "changes"
  | "tasks"
  | "background"
  | "new"
  | "clear"
  | "export"
  | "copy"
  | "rewind"
  | "resume"
  | "skills"
  | "mcp"
  | "plugins"
  | "hooks"
  | "rules"
  | "tools"
  | "settings"
  | "permissions"
  | "output-style"
  | "doctor"
  | "help";

export function groupLabel(group: SlashGroup): string {
  return { skill: t("技能"), command: t("命令"), agent: "Agent", action: t("在界面中打开") }[group];
}

function agentCommands(): SlashEntry[] {
  return [
    { group: "agent", name: "compact", description: t("压缩对话，只保留要点，腾出上下文"), args: t("[关注点]") },
    { group: "agent", name: "init", description: t("分析仓库，生成或更新 AGENTS.md") },
  ];
}

/** Old slash command names that open a control in the window instead. */
export function uiActions(): SlashEntry[] {
  const modeKey = t("也可以按 {keys}", { keys: shortcut(SHIFT, "Tab") });
  return (
    [
      ["model", ["model"], t("切换模型"), t("打开输入框下方的模型选择器")],
      ["effort", ["think", "effort"], t("调整思考强度"), t("打开思考强度选择器")],
      ["plan", ["plan"], t("切换计划模式"), modeKey],
      ["auto", ["auto", "mode"], t("切换自动模式"), modeKey],
      ["context", ["context", "cost", "status"], t("上下文和用量"), t("右侧「上下文」面板")],
      ["changes", ["diff"], t("查看改动"), t("右侧「改动」面板")],
      ["tasks", ["tasks", "todos"], t("查看任务"), t("右侧「任务」面板")],
      ["background", ["agents", "bashes"], t("后台任务"), t("右侧「后台」面板")],
      ["new", ["new"], t("新建会话"), shortcut(MOD, "N")],
      ["clear", ["clear"], t("清空上下文"), t("保留会话，模型从这里重新开始")],
      ["export", ["export"], t("导出为 Markdown"), t("会话菜单里也有")],
      ["copy", ["copy"], t("复制最后一条回复"), t("消息下方的复制按钮")],
      ["rewind", ["rewind", "checkpoint"], t("回退"), t("在你的消息上悬停，点回退按钮")],
      ["resume", ["resume", "history", "continue"], t("历史会话"), t("左侧会话列表")],
      ["skills", ["skills"], t("管理技能"), t("资源库 · 技能")],
      ["mcp", ["mcp"], t("管理 MCP 服务器"), t("资源库 · MCP")],
      ["plugins", ["plugin", "plugins", "marketplace", "reload-plugins"], t("管理插件"), t("资源库 · 插件")],
      ["hooks", ["hooks"], t("管理 Hooks"), t("资源库 · Hooks")],
      ["rules", ["memory", "rules"], t("AGENTS.md 和记忆"), t("资源库 · 规则")],
      ["tools", ["tools"], t("选择内置工具"), t("资源库 · 工具")],
      ["permissions", ["permissions", "allowed-tools"], t("权限规则"), t("设置 · 权限")],
      ["output-style", ["output-style"], t("输出风格"), t("设置 · 行为")],
      ["settings", ["config", "settings"], t("设置"), shortcut(MOD, ",")],
      ["doctor", ["doctor"], t("运行诊断"), t("设置 · 关于")],
      ["help", ["help"], t("快捷键"), t("设置 · 快捷键")],
    ] as const
  ).map(([action, aliases, name, description]) => ({ group: "action", action, aliases: [...aliases], name, description }));
}

/** Where a skill or command comes from, as the menu labels it. */
function sourceLabel(source: string): string | undefined {
  return source === "user" || source === "project" || source === "local" ? scopeLabel(source) : undefined;
}

/**
 * Skills and commands the Agent offers in this workspace, with where each one
 * comes from once the inventory is read. Plugin commands are namespaced
 * `plugin:command`. Until then the capabilities from startup are listed.
 */
export function listSlash(
  capabilities: Pick<RuntimeCapabilities, "skills" | "userCommands"> | undefined,
  inventory?: Pick<RuntimeInventory, "skills" | "commands" | "plugins">,
): SlashEntry[] {
  if (inventory) {
    const source = (item: { source: string; pluginId?: string }) => {
      if (item.source !== "plugin") return sourceLabel(item.source);
      const name = inventory.plugins.find((p) => p.pluginId === item.pluginId)?.name ?? item.pluginId?.split("@")[0];
      return name ? t("插件 {name}", { name }) : tc("插件", "one");
    };
    const skills: SlashEntry[] = inventory.skills
      .filter((s) => s.enabled)
      .map((s) => {
        const label = source(s);
        return {
          group: "skill",
          name: s.name,
          description: s.description,
          ...(s.argumentHint ? { args: s.argumentHint } : {}),
          ...(label ? { source: label } : {}),
        };
      });
    const commands: SlashEntry[] = inventory.commands
      .filter((c) => c.source !== "built-in" && c.enabled)
      .map((c) => {
        const label = source(c);
        return {
          group: "command",
          name: c.name,
          description: c.description,
          ...(c.argumentHint ? { args: c.argumentHint } : {}),
          ...(label ? { source: label } : {}),
        };
      });
    return [...skills, ...commands, ...agentCommands()];
  }
  const skills: SlashEntry[] = (capabilities?.skills ?? []).map((s) => ({ group: "skill", name: s.name, description: s.description }));
  const commands: SlashEntry[] = (capabilities?.userCommands ?? []).map((c) => {
    const plugin = c.name.includes(":") ? c.name.split(":")[0] : undefined;
    return { group: "command", name: c.name, description: c.description, ...(plugin ? { source: t("插件 {name}", { name: plugin }) } : {}) };
  });
  return [...skills, ...commands, ...agentCommands()];
}

/** Filter entries for `/query`. UI aliases follow the skills and commands: all of them for a bare `/`, then those whose old name starts with the query. */
export function matchSlash(entries: SlashEntry[], query: string): SlashEntry[] {
  const q = query.toLowerCase();
  const listed = entries.filter((e) => e.name.toLowerCase().includes(q) || (q.length > 1 && e.description.toLowerCase().includes(q)));
  listed.sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)));
  const actions = uiActions().filter((a) => !q || a.aliases?.some((x) => x.startsWith(q)));
  return [...listed, ...actions];
}

/** Resolve `/name` typed in full to a UI alias, if it is one. */
export function aliasFor(name: string): SlashEntry | undefined {
  return uiActions().find((a) => a.aliases?.includes(name));
}
