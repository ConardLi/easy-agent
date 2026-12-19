import { t } from "../../shared/i18n";
import type { PermissionMode } from "../agent/viewModel";

/** Permission modes in the order ⇧Tab and ⌘. step through them. */
export function modes(): { id: PermissionMode; label: string; hint: string }[] {
  return [
    { id: "default", label: t("询问"), hint: t("编辑文件和执行命令前先问你") },
    { id: "plan", label: t("计划"), hint: t("只读分析，先给出计划，批准后再动手") },
    { id: "auto", label: t("自动"), hint: t("安全的操作直接执行，有风险的才问你") },
  ];
}

export function nextMode(mode: PermissionMode): PermissionMode {
  const order = modes().map((m) => m.id);
  return order[(order.indexOf(mode) + 1) % order.length]!;
}
