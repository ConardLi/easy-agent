import { FileJson, FileText, Package, PanelLeftOpen, Plug, ScrollText, Search, Sparkles, Webhook, Wrench, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n";
import { Button, cn, IconButton, MOD, Spinner, Tooltip } from "../../design/primitives";
import { desktop } from "../../lib/desktop";
import { tokens } from "../../lib/format";
import { type CustomizeTab, loadInventory, useCustomize, useWorkspaceData } from "../../state/customize";
import { restartStaleAgents, useAgents } from "../../state/agents";
import { usePrefs } from "../../state/prefs";
import { useSessions } from "../../state/sessions";
import { useActiveWorkspace, useRuntime } from "../../state/workspaces";
import { WindowControls } from "../shell/WindowControls";
import { WorkspaceAvatar } from "../workspace/WorkspaceAvatar";
import { HooksPage } from "./HooksPage";
import { McpPage } from "./McpPage";
import { type FixedGroup, fixedCost, GROUP_COLORS } from "./model";
import { PluginsPage } from "./PluginsPage";
import { RulesPage } from "./RulesPage";
import { SkillsPage } from "./SkillsPage";
import { ToolsPage } from "./ToolsPage";

interface TabInfo {
  id: CustomizeTab;
  label: string;
  /** The line under the label: the English name, or a note where the label is already English. Hidden when it repeats the label. */
  sub: string;
  /** Placeholder of the search box while this page is open. */
  search: string;
  icon: typeof Sparkles;
  group: FixedGroup | null;
}

function tabs(): TabInfo[] {
  return [
    { id: "skills", label: t("技能"), sub: "Skills", search: t("搜索技能"), icon: Sparkles, group: "skills" },
    { id: "mcp", label: "MCP", sub: "Servers", search: t("搜索MCP"), icon: Plug, group: "mcp" },
    { id: "plugins", label: t("插件"), sub: "Plugins", search: t("搜索插件"), icon: Package, group: "plugins" },
    { id: "hooks", label: "Hooks", sub: t("不占上下文"), search: t("搜索Hooks"), icon: Webhook, group: null },
    { id: "rules", label: t("规则"), sub: "Rules", search: t("搜索规则"), icon: ScrollText, group: "rules" },
    { id: "tools", label: t("工具"), sub: "Tools", search: t("搜索工具"), icon: Wrench, group: "tools" },
  ];
}

export function CustomizeView() {
  const tab = useCustomize((s) => s.tab);
  const openCustomize = useCustomize((s) => s.openCustomize);
  const closeCustomize = useCustomize((s) => s.closeCustomize);
  const sidebarOpen = usePrefs((s) => s.sidebarOpen);
  const toggleSidebar = usePrefs((s) => s.toggleSidebar);
  const workspace = useActiveWorkspace();
  const status = useRuntime(workspace?.id).status;
  const stale = useAgents((s) => (workspace ? s.staleMcp[workspace.id] : undefined));
  const busy = useSessions((s) => Object.values(s.views).some((view) => view.workspaceId === workspace?.id && view.busy));
  const { inventory, error } = useWorkspaceData();
  const [query, setQuery] = useState("");
  const pages = tabs();

  // Read the inventory again when the workspace's Agent (re)starts.
  useEffect(() => {
    if (status.state === "ready") void loadInventory(workspace?.id ?? null);
  }, [status, workspace?.id]);

  const cost = fixedCost(inventory);
  const groups = (Object.keys(cost) as FixedGroup[]).map((id) => ({ id, tokens: cost[id], color: GROUP_COLORS[id] }));
  const fixed = groups.reduce((n, g) => n + g.tokens, 0);

  const counts: Record<CustomizeTab, number> = {
    skills: inventory?.skills.length ?? 0,
    mcp: inventory?.mcpServers.length ?? 0,
    plugins: inventory?.plugins.length ?? 0,
    hooks: inventory?.hooks.length ?? 0,
    rules: inventory?.rules.length ?? 0,
    tools: inventory?.tools.filter((tool) => !tool.mcpServer).length ?? 0,
  };

  const files = [
    { label: "~/.easy-agent/settings.json", path: "~/.easy-agent/settings.json", icon: FileJson },
    { label: ".easy-agent/settings.json", path: `${workspace?.path}/.easy-agent/settings.json`, icon: FileJson },
    { label: ".easy-agent/settings.local.json", path: `${workspace?.path}/.easy-agent/settings.local.json`, icon: FileJson },
    { label: ".mcp.json", path: `${workspace?.path}/.mcp.json`, icon: FileJson },
    { label: "AGENTS.md", path: `${workspace?.path}/AGENTS.md`, icon: FileText },
  ];

  const Page = { skills: SkillsPage, mcp: McpPage, plugins: PluginsPage, hooks: HooksPage, rules: RulesPage, tools: ToolsPage }[tab];

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="drag titlebar-end flex h-[52px] shrink-0 items-center gap-3 border-b border-line px-3">
        {!sidebarOpen && (
          <div className="flex items-center gap-2 pl-1.5">
            <WindowControls />
            <Tooltip content={t("展开侧边栏")} keys={[MOD, "B"]}>
              <IconButton onClick={toggleSidebar} className="ml-2" aria-label={t("展开侧边栏")}>
                <PanelLeftOpen />
              </IconButton>
            </Tooltip>
          </div>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-1.5">
          <h1 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{t("资源库")}</h1>
          {workspace && (
            <span className="no-drag flex items-center gap-1.5 rounded-md border border-line px-1.5 py-0.5 text-[11.5px] text-fg-2">
              <WorkspaceAvatar name={workspace.name} color={workspace.color} size={14} />
              {workspace.name}
            </span>
          )}
          <span className="hidden text-[11.5px] text-fg-3 md:inline">{t("安装资源，选择使用它们的 Agent")}</span>
        </div>
        <div className="no-drag relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={pages.find((page) => page.id === tab)?.search}
            className="h-7 w-[200px] rounded-lg border border-line bg-surface pl-8 pr-2 text-[12.5px] text-fg outline-none transition-colors placeholder:text-fg-3 focus:border-accent-line focus:bg-canvas"
          />
        </div>
        <Tooltip content={t("返回对话")}>
          <IconButton onClick={closeCustomize} aria-label={t("返回对话")}>
            <X />
          </IconButton>
        </Tooltip>
      </header>
      {!!stale?.length && (
        <div className="flex items-center gap-3 border-b border-warning/30 bg-warning/10 px-4 py-2 text-[12px] text-fg-2">
          <span className="flex-1">{t("{names} 的 MCP 或插件服务器配置已改变，重启进程后全部生效。", { names: stale.join(t("、")) })}</span>
          <Button size="sm" disabled={busy} onClick={() => void restartStaleAgents()}>
            {busy ? t("回合结束后可重启") : t("重启受影响的 Agent")}
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <nav className="flex w-[236px] shrink-0 flex-col border-r border-line bg-surface/40 px-2.5 py-3">
          <div className="flex flex-col gap-0.5">
            {pages.map((page) => {
              const active = tab === page.id;
              return (
                <button
                  key={page.id}
                  type="button"
                  onClick={() => {
                    openCustomize(page.id);
                    setQuery("");
                  }}
                  className={cn(
                    "relative flex h-11 items-center gap-2.5 rounded-[10px] px-2.5 text-left transition-colors",
                    active ? "text-fg" : "text-fg-2 hover:bg-fg/[0.04] hover:text-fg",
                  )}
                >
                  {active && (
                    <motion.span
                      layoutId="customize-tab"
                      className="absolute inset-0 rounded-[10px] bg-fg/[0.06]"
                      transition={{ type: "spring", bounce: 0.15, duration: 0.35 }}
                    />
                  )}
                  <span
                    className={cn(
                      "relative flex size-7 items-center justify-center rounded-lg border",
                      active ? "border-transparent bg-accent text-accent-fg" : "border-line bg-canvas",
                    )}
                  >
                    <page.icon className="size-3.5" />
                  </span>
                  <span className="relative min-w-0 flex-1">
                    <span className="block text-[13px] font-medium leading-tight">{page.label}</span>
                    {page.sub !== page.label && <span className="tabular block text-[11px] leading-tight text-fg-3">{page.sub}</span>}
                  </span>
                  <span className="tabular relative text-[11.5px] text-fg-3">{counts[page.id]}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-5 rounded-xl border border-line bg-canvas p-3">
            <div className="text-[11px] text-fg-3">
              {t("Agent「{agent}」的资源开销", { agent: status.state === "ready" ? status.harness.name : "default" })}
            </div>
            <div className="tabular mt-0.5 text-[17px] font-semibold tracking-[-0.02em] text-fg">
              {tokens(fixed)}
              <span className="ml-1 text-[11.5px] font-normal text-fg-3">tokens</span>
            </div>
            <div className="mt-2.5 flex h-1.5 gap-[2px] overflow-hidden rounded-full">
              {groups
                .filter((g) => g.tokens > 0)
                .map((g) => (
                  <span key={g.id} className="h-full first:rounded-l-full last:rounded-r-full" style={{ flexGrow: g.tokens, background: g.color }} />
                ))}
            </div>
            <div className="mt-2 text-[11px] leading-[1.5] text-fg-3">
              {t("页面内的用量与连接状态以这个 Agent 为参考。每行的 Agent 菜单显示各自的使用情况，实际用量请在会话的上下文面板查看。")}
            </div>
          </div>

          <div className="mt-auto">
            <div className="mb-1.5 px-1 text-[11px] font-medium text-fg-3">{t("配置文件")}</div>
            {files.map((f) => (
              <button
                key={f.label}
                type="button"
                disabled={!workspace}
                onClick={() => void desktop.app.openPath(f.path)}
                className="flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left font-mono text-[11px] text-fg-3 transition-colors hover:bg-fg/[0.04] hover:text-fg-2"
              >
                <f.icon className="size-3 shrink-0" />
                <span className="truncate">{f.label}</span>
              </button>
            ))}
          </div>
        </nav>

        <div className="relative min-w-0 flex-1 overflow-hidden">
          <div className="scroll-thin h-full overflow-y-auto">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={`${tab}-${workspace?.id}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="mx-auto w-full max-w-[900px] px-10 pb-16 pt-8"
              >
                {inventory ? (
                  <Page query={query} />
                ) : (
                  <div className="flex flex-col items-center gap-3 py-24 text-center text-[13px] text-fg-3">
                    {workspace && !error ? <Spinner /> : null}
                    {!workspace ? t("打开一个工作区后，可以在这里管理它的技能、MCP、规则和工具。") : (error ?? t("正在读取 Agent 加载的内容…"))}
                  </div>
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </div>
    </section>
  );
}
