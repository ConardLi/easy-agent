/**
 * What about a workspace's Agent needs the person's attention before or
 * during a conversation, from what the Agent reports (`config/read`,
 * `runtime/inventory`). Pure functions, no state.
 */

import type { ConfigSnapshot, RuntimeInventory } from "../../../shared/agent";
import { t } from "../../../shared/i18n";
import { modelLabel } from "../../lib/modelChoices";

export interface ModelProblem {
  title: string;
  detail?: string;
}

/**
 * Why a message sent now would fail before reaching a model: nothing is
 * configured, several profiles are and none is chosen, or the profile it
 * would use has no credential or does not resolve. `model` is the session's profile, or the draft's; unset means the
 * workspace default. Problems only the provider can see (a wrong key) are
 * reported when the request fails.
 */
export function modelProblem(config: ConfigSnapshot | undefined, model: string | undefined): ModelProblem | null {
  if (!config) return null;
  const { profiles, defaultModel, warnings } = config.models;
  if (Object.keys(profiles).length === 0) {
    const warning = warnings.find((w) => /^models\./.test(w));
    return { title: t("还没有可用的模型。添加模型和 API Key 后才能开始对话。"), ...(warning ? { detail: warning } : {}) };
  }
  const id = model || defaultModel;
  if (!id)
    return {
      title: t("有 {count} 个模型，但还没有选定默认模型。选一个后才能发送消息。", { count: Object.keys(profiles).length }),
      detail: t("在模型设置里设为默认，或用输入框下方的模型选择器给这个会话选一个。"),
    };
  const profile = profiles[id];
  if (!profile) {
    const warning = warnings.find((w) => w.startsWith(`models.${id}`));
    return warning ? { title: t("模型「{model}」的连接配置读不出来。", { model: id }), detail: warning } : null;
  }
  if (!profile.hasApiKey && profile.authentication.type !== "none")
    return { title: t("模型「{model}」还没有 API Key，发送消息前先在模型设置里填写。", { model: modelLabel(profile) }) };
  return null;
}

/** MCP servers that failed to connect, with the Agent's error. */
export function failedMcpServers(inventory: RuntimeInventory | undefined): { name: string; error: string }[] {
  return (inventory?.mcpServers ?? []).filter((s) => s.status === "failed").map((s) => ({ name: s.name, error: s.error ?? "" }));
}
