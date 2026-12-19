import { FolderOpen, Globe, HardDrive, Settings2, Shield } from "lucide-react";
import type { ConfigScope } from "../../shared/agent";
import { t } from "../../shared/i18n";

/** A settings file the client writes. */
export type WriteScope = ConfigScope;
/** Any settings layer, including command-line flags and managed policy, which the client only reads. */
export type SettingLayer = WriteScope | "flag" | "policy";

export const WRITE_SCOPES: WriteScope[] = ["user", "project", "local"];

export function scopeLabel(layer: SettingLayer): string {
  return { user: t("全局"), project: t("项目"), local: t("本机"), flag: t("启动参数"), policy: t("策略") }[layer];
}
export const SCOPE_FILE: Record<SettingLayer, string> = {
  user: "~/.easy-agent/settings.json",
  project: ".easy-agent/settings.json",
  local: ".easy-agent/settings.local.json",
  flag: "--settings",
  policy: "managed-settings.json",
};
export function scopeHint(scope: WriteScope): string {
  return { user: t("对你的所有项目生效"), project: t("提交到仓库，团队成员共享"), local: t("只在这台机器上生效，不提交") }[scope];
}
export const SCOPE_ICON = { user: Globe, project: FolderOpen, local: HardDrive, flag: Settings2, policy: Shield } as const;
