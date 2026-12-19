import {
  Copy,
  Download,
  Ellipsis,
  Eraser,
  GitBranch,
  GitFork,
  Layers,
  PanelLeftOpen,
  PanelRight,
  Search,
  SquareArrowOutUpRight,
  SquarePen,
} from "lucide-react";
import { t } from "../../../shared/i18n";
import { ContextRing } from "../../design/ContextRing";
import { cn, IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, MOD, Tooltip } from "../../design/primitives";
import { SHIFT } from "../../lib/platform";
import { tokens } from "../../lib/format";
import { copyLastReply, exportSession, forkSession, newSession, openInEditor, runCommand } from "../../state/actions";
import { usePrefs } from "../../state/prefs";
import { useActiveView } from "../../state/sessions";
import { useUi } from "../../state/ui";
import { useActiveWorkspace, useRuntime } from "../../state/workspaces";
import { useSessionList } from "../workspace/sessionList";
import { WindowControls } from "./WindowControls";

export function TopBar() {
  const sidebarOpen = usePrefs((s) => s.sidebarOpen);
  const toggleSidebar = usePrefs((s) => s.toggleSidebar);
  const workspace = useActiveWorkspace();
  const runtime = useRuntime(workspace?.id);
  const view = useActiveView();
  const items = useSessionList(workspace?.id);

  const title = !workspace ? "Easy Agent" : view ? (items.find((i) => i.id === view.id)?.title ?? t("新会话")) : t("新会话");
  const context = view?.usage?.context ?? null;

  const rightPanel = useUi((s) => s.rightPanel);
  const rightTab = useUi((s) => s.rightTab);
  const setRightPanel = useUi((s) => s.setRightPanel);

  // The window buttons of Windows and Linux sit over the rightmost header: this one, or the details panel when it is open.
  return (
    <header className={cn("drag flex h-[52px] shrink-0 select-none items-center gap-3 border-b border-line px-3", !(rightPanel && view) && "titlebar-end")}>
      {!sidebarOpen && (
        <div className="flex items-center gap-2 pl-1.5">
          <WindowControls />
          <div className="ml-2 flex items-center">
            <Tooltip content={t("展开侧边栏")} keys={[MOD, "B"]}>
              <IconButton onClick={toggleSidebar} aria-label={t("展开侧边栏")}>
                <PanelLeftOpen />
              </IconButton>
            </Tooltip>
            <Tooltip content={t("新建会话")} keys={[MOD, "N"]}>
              <IconButton onClick={() => (workspace ? newSession() : useUi.getState().toast(t("先打开一个工作区")))} aria-label={t("新建会话")}>
                <SquarePen />
              </IconButton>
            </Tooltip>
            <Tooltip content={t("搜索会话和命令")} keys={[MOD, "K"]}>
              <IconButton onClick={() => useUi.getState().setPalette(true)} aria-label={t("搜索")}>
                <Search />
              </IconButton>
            </Tooltip>
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-1.5">
        <h1 className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{title}</h1>
        {workspace && runtime.branch && (
          <span className="no-drag hidden shrink-0 items-center gap-1 rounded-md border border-line px-1.5 py-0.5 font-mono text-[11px] text-fg-3 sm:flex">
            <GitBranch className="size-3" />
            {runtime.branch}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1">
        {view && context && (
          <Tooltip
            content={
              <span className="flex flex-col gap-0.5 py-0.5">
                <span>
                  {t("上下文 {used} / {window}（{percent}%）", { used: tokens(context.tokens), window: tokens(context.window), percent: context.percent })}
                </span>
                {!view.usage?.lastCall && <span className="text-white/60">{t("估算，还没有请求回报用量")}</span>}
                {view.usage && (
                  <span className="text-white/60">
                    {t("本会话输入 {input} · 输出 {output}", { input: tokens(view.usage.total.input_tokens), output: tokens(view.usage.total.output_tokens) })}
                  </span>
                )}
              </span>
            }
          >
            <button
              type="button"
              onClick={() => setRightPanel(!(rightPanel && rightTab === "context"), "context")}
              className="no-drag tabular flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-fg-3 transition-colors hover:bg-surface-2 hover:text-fg-2"
            >
              <ContextRing used={context.tokens} total={context.window} size={15} />
              {context.percent}%
            </button>
          </Tooltip>
        )}
        {workspace && (
          <Tooltip content={t("在编辑器中打开")} keys={[MOD, SHIFT, "O"]}>
            <IconButton onClick={() => void openInEditor(workspace.id)} aria-label={t("在编辑器中打开")}>
              <SquareArrowOutUpRight />
            </IconButton>
          </Tooltip>
        )}
        {view && (
          <Menu>
            <Tooltip content={t("会话操作")}>
              <MenuTrigger asChild>
                <IconButton aria-label={t("会话操作")}>
                  <Ellipsis />
                </IconButton>
              </MenuTrigger>
            </Tooltip>
            <MenuContent align="end" className="w-[220px]">
              <MenuItem icon={<GitFork />} onSelect={() => void forkSession(view.workspaceId, view.id, title)}>
                {t("分叉会话")}
              </MenuItem>
              <MenuItem icon={<Copy />} onSelect={() => void copyLastReply()}>
                {t("复制最后一条回复")}
              </MenuItem>
              <MenuItem icon={<Download />} onSelect={() => void exportSession(view.id)}>
                {t("导出为 Markdown")}
              </MenuItem>
              <MenuSeparator />
              <MenuItem icon={<Layers />} onSelect={() => void runCommand("compact")}>
                {t("压缩上下文")}
              </MenuItem>
              <MenuItem icon={<Eraser />} onSelect={() => void runCommand("clear")}>
                {t("清空上下文")}
              </MenuItem>
            </MenuContent>
          </Menu>
        )}
        <Tooltip content={rightPanel ? t("隐藏详情面板") : t("显示详情面板")} keys={[MOD, "J"]}>
          <IconButton active={rightPanel && !!view} disabled={!view} onClick={() => setRightPanel(!rightPanel)} aria-label={t("详情面板")}>
            <PanelRight />
          </IconButton>
        </Tooltip>
      </div>
    </header>
  );
}
