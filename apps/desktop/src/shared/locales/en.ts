/**
 * English interface text, keyed by the Chinese source text that `t()` is
 * called with (see ../i18n.ts). Entries are grouped by feature; a function
 * entry receives the call's values, e.g. to pick a plural.
 * `npm run check:i18n` reports keys without an entry, entries no call uses,
 * and placeholders that differ from the key's.
 */

import type { Catalog, Vars } from "../i18n";

/** "1 file", "3 files". */
const plural = (n: Vars[string] | undefined, one: string, many = `${one}s`) => `${n} ${Number(n) === 1 ? one : many}`;

export const en: Catalog = {
  // ── Application menu ──
  "关于 Easy Agent": "About Easy Agent",
  "设置…": "Settings…",
  服务: "Services",
  "隐藏 Easy Agent": "Hide Easy Agent",
  隐藏其他: "Hide others",
  全部显示: "Show all",
  "退出 Easy Agent": "Quit Easy Agent",
  文件: "File",
  新建会话: "New session",
  "打开文件夹…": "Open folder…",
  "资源库…": "Library…",
  关闭窗口: "Close window",
  退出: "Quit",
  编辑: "Edit",
  撤销: "Undo",
  重做: "Redo",
  剪切: "Cut",
  复制: "Copy",
  粘贴: "Paste",
  全选: "Select all",
  显示: "View",
  切换侧边栏: "Toggle sidebar",
  主题: "Theme",
  强调色: "Accent color",
  实际大小: "Actual size",
  放大: "Zoom in",
  缩小: "Zoom out",
  全屏: "Full screen",
  重新加载: "Reload",
  开发者工具: "Developer tools",
  窗口: "Window",
  最小化: "Minimize",
  缩放: "Zoom",
  前置全部窗口: "Bring all to front",
  帮助: "Help",
  "Easy Agent 文档": "Easy Agent documentation",

  // ── Main process: dialogs and messages ──
  打开文件夹: "Open folder",
  "导入 Agent": "Import Agent",
  选择技能文件夹: "Choose a skill folder",
  "文件太大，不像是导出的 Agent": "This file is too large to be an exported Agent",
  "{file} 不是 JSON 文件": "{file} isn't a JSON file",
  没有这个工作区: "No such workspace",
  开发版本不检查更新: "Development builds don't check for updates",
  "系统钥匙串不可用，请改用 ${环境变量名} 引用密钥": "The system keychain isn't available. Refer to the key as ${VARIABLE_NAME} instead",

  // ── Main process: Agent processes ──
  "Agent 进程没有启动": "The Agent process hasn't started",
  "Agent 进程已经退出": "The Agent process has exited",
  "这个工作区的 Agent 进程还没有启动": "This workspace's Agent process hasn't started yet",
  "Agent「{agent}」的进程没能启动：{error}": 'The process for Agent "{agent}" failed to start: {error}',
  "这个版本的 eagent 不能按 Agent 启动（{error}）": "This version of eagent can't start a specific Agent ({error})",
  "会话 {session} 没能恢复：{error}": "Couldn't resume session {session}: {error}",
  "信号 {signal}": "signal {signal}",
  "退出码 {code}": "exit code {code}",
  "{line}（{detail}）": "{line} ({detail})",
  "Agent 进程意外退出（{detail}）": "The Agent process exited unexpectedly ({detail})",
  "Agent 进程没能启动（{detail}）": "The Agent process failed to start ({detail})",

  // ── Main process: Library files ──
  需要绝对路径: "An absolute path is required",
  "不能访问这个位置：{path}": "This location isn't accessible: {path}",
  "只能编辑 Markdown 文件": "Only Markdown files can be edited",
  不是文件: "Not a file",
  "文件太大，请在编辑器里打开": "This file is too large; open it in an editor",
  "请选择技能文件夹或 SKILL.md": "Choose a skill folder or a SKILL.md file",
  "这个文件夹里没有 SKILL.md": "This folder has no SKILL.md",
  "技能名「{name}」只能用字母、数字、点、下划线和连字符": 'The skill name "{name}" can only use letters, digits, dots, underscores, and hyphens',
  "已经有一个名为 {name} 的技能": "A skill named {name} already exists",
  不能把技能复制到它自己的文件夹里: "A skill can't be copied into its own folder",
  "只能删除全局或项目 skills 文件夹里的技能": "Only skills in the user or project skills folder can be deleted",
  "服务器名只能用字母、数字、点、下划线和连字符": "Server names can only use letters, digits, dots, underscores, and hyphens",
  ".mcp.json 不是合法的 JSON，请先在编辑器里修好": ".mcp.json isn't valid JSON. Fix it in an editor first",

  // ── Dates and times ──
  刚刚: "Just now",
  "{count} 分钟前": ({ count }) => `${count} min ago`,
  "{count} 小时前": ({ count }) => `${plural(count, "hour")} ago`,
  昨天: "Yesterday",
  "{count} 天前": ({ count }) => `${plural(count, "day")} ago`,
  置顶: "Pinned",
  今天: "Today",
  "过去 7 天": "Previous 7 days",
  更早: "Earlier",

  // ── Settings: language ──
  界面语言: "Language",
  "「跟随系统」按系统的首选语言显示": "System uses your system's preferred language",

  // ── Themes and accent colors ──
  跟随系统: "System",
  深色: "Dark",
  浅色: "Light",
  鸢尾: "Iris",
  余烬: "Ember",
  玉石: "Jade",
  晴空: "Sky",
  蔷薇: "Rose",
  石墨: "Graphite",
};
