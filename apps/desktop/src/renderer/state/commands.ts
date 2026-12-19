/**
 * Window commands, registered once: the application menu sends their ids,
 * and the command palette lists them with the same names and shortcuts.
 */

import type { MenuCommand } from "../../shared/contract";
import { t } from "../../shared/i18n";
import { MOD, SHIFT } from "../lib/platform";
import { cycleMode, newSession, openFolder, openInEditor } from "./actions";
import { useCustomize } from "./customize";
import { usePrefs } from "./prefs";
import { useSessions } from "./sessions";
import { useSettings } from "./settings";
import { useUi } from "./ui";
import { useWorkspaces } from "./workspaces";

export interface AppCommand {
  id: MenuCommand;
  label: string;
  keys?: string[];
  /** Hidden from the palette when it does not apply, e.g. no workspace is open. */
  available?: () => boolean;
}

const hasWorkspace = () => !!useWorkspaces.getState().activeId;
const hasSession = () => !!useSessions.getState().activeId;

export function appCommands(): AppCommand[] {
  return [
    { id: "new-session", label: t("新建会话"), keys: [MOD, "N"], available: hasWorkspace },
    { id: "open-folder", label: t("打开文件夹…"), keys: [MOD, "O"] },
    { id: "clone-repository", label: t("克隆仓库…") },
    { id: "open-in-editor", label: t("在编辑器中打开"), keys: [MOD, SHIFT, "O"], available: hasWorkspace },
    { id: "open-customize", label: t("资源库"), keys: [MOD, ";"] },
    { id: "open-settings", label: t("设置"), keys: [MOD, ","] },
    { id: "toggle-sidebar", label: t("切换侧边栏"), keys: [MOD, "B"] },
    { id: "toggle-details", label: t("切换详情面板"), keys: [MOD, "J"], available: hasSession },
    { id: "cycle-mode", label: t("切换权限模式"), keys: [MOD, "."] },
    { id: "command-palette", label: t("命令面板"), keys: [MOD, "K"], available: () => false },
  ];
}

const ACTIONS: Record<MenuCommand, () => void> = {
  "toggle-sidebar": () => usePrefs.getState().toggleSidebar(),
  "toggle-details": () => {
    const ui = useUi.getState();
    ui.setRightPanel(!ui.rightPanel);
  },
  "new-session": () => newSession(),
  "open-folder": () => void openFolder(),
  "clone-repository": () => useUi.getState().setCloning(true),
  "open-in-editor": () => void openInEditor(),
  "open-settings": () => {
    const settings = useSettings.getState();
    if (settings.open) settings.closeSettings();
    else settings.openSettings();
  },
  "open-customize": () => {
    const customize = useCustomize.getState();
    if (customize.open) customize.closeCustomize();
    else customize.openCustomize();
  },
  "command-palette": () => {
    const ui = useUi.getState();
    ui.setPalette(!ui.palette);
  },
  "cycle-mode": () => cycleMode(),
};

export function runAppCommand(id: MenuCommand): void {
  ACTIONS[id]();
}
