import { t } from "../../shared/i18n";
import type { PermissionMode, StandardMode } from "../agent/viewModel";

/** Permission modes in the order ⇧Tab and ⌘. step through them. */
export function modes(): { id: StandardMode; label: string; hint: string }[] {
  return [
    { id: "default", label: t("询问"), hint: t("编辑文件和执行命令前先问你") },
    { id: "plan", label: t("计划"), hint: t("只读分析，先给出计划，批准后再动手") },
    { id: "auto", label: t("自动"), hint: t("安全的操作直接执行，有风险的才问你") },
  ];
}

export function nextMode(mode: PermissionMode): StandardMode {
  if (mode === "yolo") return "default";
  const order = modes().map((m) => m.id);
  return order[(order.indexOf(mode) + 1) % order.length]!;
}

type Review = NonNullable<import("../../shared/agent").SessionState["autoReview"]>;

/** System-generated review failures have stable codes, independent of the model's language. */
export function reviewExplanation(review: Review): string {
  if (review.status === "off") return t("此 Agent 已关闭自动审核，需要手动确认。");
  switch (review.reason) {
    case "incompatible":
      return t("当前连接不支持这次自动审核，请检查指定工具调用能力。");
    case "configuration":
      return t("请检查审核模型和凭据。");
    case "timeout":
      return t("自动审核超时，需要手动确认。");
    case "missing_verdict":
      return t("审核模型没有返回判定，需要手动确认。");
    case "malformed_verdict":
      return t("审核模型返回的判定无效，需要手动确认。");
    default:
      return t("自动审核服务暂时不可用，需要手动确认。");
  }
}
