import { t } from "../../../shared/i18n";

/** A short explanation for the conversation. Keep the original diagnostic for inspection and copying. */
export function modelErrorSummary(detail: string): { status?: string; message?: string } {
  const body = detail.replace(/^API Error:\s*/, "");
  const status = /^(?:HTTP\s+)?([45]\d\d)\b[:\s]*/i.exec(body);
  let message = body.slice(status?.[0].length ?? 0).trim();
  let reason: unknown;
  if (message.startsWith("{")) {
    try {
      const data = JSON.parse(message);
      reason = data.error?.reason ?? data.reason ?? data.error?.code ?? data.code;
      const text = data.error?.message ?? data.message ?? data.error;
      message = typeof text === "string" ? text.trim() : "";
    } catch {
      // A truncated response still has a useful HTTP status and expandable details.
      message = "";
    }
  }
  if (reason === "incompatible_thinking_history" || /signed or encrypted thinking belongs to another model or origin/i.test(message)) {
    message = t("当前模型无法使用之前的推理记录。请切回原模型或新建会话。");
  } else if (/^(?:TypeError:\s*)?Cannot read properties of (?:undefined|null)\b/.test(message)) {
    message = t("处理请求时缺少必要的数据。");
  } else if (/^[{[<]/.test(message)) {
    message = "";
  } else {
    message = message
      .replace(/\s+/g, " ")
      .replace(/ Request ID: \S+$/i, "")
      .replace(/^(.{140}).+$/u, "$1…");
  }
  return { status: status?.[1], message: message || undefined };
}
