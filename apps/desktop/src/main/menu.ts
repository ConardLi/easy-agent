import { Menu, type MenuItemConstructorOptions, shell } from "electron";
import { ACCENTS, type MenuCommand, type Prefs, THEMES } from "../shared/contract";
import { t, tc } from "../shared/i18n";
import { accentLabel, themeLabel } from "../shared/labels";

export interface MenuOptions {
  prefs: Prefs;
  send(command: MenuCommand): void;
  updatePrefs(patch: Partial<Prefs>): void;
}

/** Shortcuts live here so they show up in the system menu bar and work while any control has focus. */
export function buildMenu({ prefs, send, updatePrefs }: MenuOptions): Menu {
  const isMac = process.platform === "darwin";
  const command = (label: string, accelerator: string, cmd: MenuCommand): MenuItemConstructorOptions => ({
    id: cmd,
    label,
    ...(accelerator ? { accelerator } : {}),
    click: () => send(cmd),
  });
  // The window handles these keys itself (App.tsx); the menu only shows them, so a key press runs once.
  const pageKey = (label: string, accelerator: string, cmd: MenuCommand): MenuItemConstructorOptions => ({
    ...command(label, accelerator, cmd),
    registerAccelerator: false,
  });

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "Easy Agent",
            submenu: [
              { role: "about", label: t("关于 Easy Agent") },
              { type: "separator" },
              command(t("设置…"), "CmdOrCtrl+,", "open-settings"),
              { type: "separator" },
              { role: "services", label: t("服务") },
              { type: "separator" },
              { role: "hide", label: t("隐藏 Easy Agent") },
              { role: "hideOthers", label: t("隐藏其他") },
              { role: "unhide", label: t("全部显示") },
              { type: "separator" },
              { role: "quit", label: t("退出 Easy Agent") },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: tc("文件", "menu"),
      submenu: [
        command(t("新建会话"), "CmdOrCtrl+N", "new-session"),
        command(t("打开文件夹…"), "CmdOrCtrl+O", "open-folder"),
        command(t("克隆仓库…"), "", "clone-repository"),
        { type: "separator" },
        command(t("在编辑器中打开"), "CmdOrCtrl+Shift+O", "open-in-editor"),
        { type: "separator" },
        command(t("资源库…"), "CmdOrCtrl+;", "open-customize"),
        { type: "separator" },
        ...(isMac ? [] : [command(t("设置…"), "CmdOrCtrl+,", "open-settings"), { type: "separator" } as const]),
        isMac ? { role: "close", label: t("关闭窗口") } : { role: "quit", label: t("退出") },
      ],
    },
    {
      label: tc("编辑", "menu"),
      submenu: [
        { role: "undo", label: t("撤销") },
        { role: "redo", label: t("重做") },
        { type: "separator" },
        { role: "cut", label: t("剪切") },
        { role: "copy", label: t("复制") },
        { role: "paste", label: t("粘贴") },
        { role: "selectAll", label: t("全选") },
      ],
    },
    {
      label: tc("显示", "menu"),
      submenu: [
        pageKey(t("命令面板…"), "CmdOrCtrl+K", "command-palette"),
        { type: "separator" },
        command(t("切换侧边栏"), "CmdOrCtrl+B", "toggle-sidebar"),
        pageKey(t("切换详情面板"), "CmdOrCtrl+J", "toggle-details"),
        pageKey(t("切换权限模式"), "CmdOrCtrl+.", "cycle-mode"),
        { type: "separator" },
        {
          label: t("主题"),
          submenu: THEMES.map((theme) => ({
            id: `theme-${theme}`,
            label: themeLabel(theme),
            type: "radio",
            checked: prefs.theme === theme,
            click: () => updatePrefs({ theme }),
          })),
        },
        {
          label: t("强调色"),
          submenu: ACCENTS.map((accent) => ({
            id: `accent-${accent.id}`,
            label: accentLabel(accent.id),
            type: "radio",
            checked: prefs.accent === accent.id,
            click: () => updatePrefs({ accent: accent.id }),
          })),
        },
        { type: "separator" },
        { role: "resetZoom", label: t("实际大小") },
        { role: "zoomIn", label: t("放大") },
        { role: "zoomOut", label: t("缩小") },
        { type: "separator" },
        { role: "togglefullscreen", label: t("全屏") },
        { type: "separator" },
        { role: "reload", label: t("重新加载") },
        { role: "toggleDevTools", label: t("开发者工具") },
      ],
    },
    {
      label: t("窗口"),
      submenu: [
        { role: "minimize", label: t("最小化") },
        { role: "zoom", label: t("缩放") },
        ...(isMac ? [{ role: "front", label: t("前置全部窗口") } as const] : []),
      ],
    },
    {
      label: t("帮助"),
      submenu: [{ label: t("Easy Agent 文档"), click: () => void shell.openExternal("https://github.com/ConardLi/easy-agent#readme") }],
    },
  ];
  return Menu.buildFromTemplate(template);
}
