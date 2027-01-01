import type { SessionProgress } from "../../../shared/agent";
import { t } from "../../../shared/i18n";
import type { SessionView } from "../../agent/projector/session";
import { taskAction } from "../../agent/tools";
import { relativeTo } from "../../lib/format";
import { partialInput } from "../../lib/partialJson";

/** Describe the action without computing diffs or rendering a tool's full output on each progress tick. */
export function progressAction(
  view: Pick<SessionView, "tools" | "pendingRequests" | "tasks" | "cwd">,
  step: Pick<SessionProgress["steps"][number], "name" | "id">,
): string {
  const pending = view.pendingRequests.find((r) => r.kind === "permission" && r.toolUseId === step.id);
  const live = view.tools[step.id];
  const permission = pending?.kind === "permission" ? pending : undefined;
  const input = permission?.input ?? live?.input ?? partialInput(live?.inputJson?.slice(0, 4096));
  const key = permission?.render?.summaryKey ?? live?.render?.summaryKey;
  const field = (key: string) => {
    const value = input?.[key];
    return typeof value === "string" ? value.slice(0, 360).replace(/\s+/g, " ").trim() : "";
  };
  const label = (action: string, target: string) => (target ? `${action} ${target}` : action);
  switch (step.name) {
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "Read": {
      const path = field("file_path");
      const action = step.name === "Write" ? t("写入文件") : step.name === "Read" ? t("读取文件") : t("编辑文件");
      return label(action, relativeTo(path, view.cwd) ?? path);
    }
    case "Bash":
    case "PowerShell":
      return field("description") || label(t("运行命令"), field("command"));
    case "Grep":
    case "Glob":
      return label(step.name === "Glob" ? t("查找文件") : t("搜索"), field("pattern"));
    case "WebFetch":
      return label(t("读取网页"), field("url"));
    case "WebSearch":
      return label(t("搜索网页"), field("query"));
    case "TaskCreate":
      return label(t("创建任务"), field("subject"));
    case "TaskUpdate":
    case "TaskGet": {
      const id = field("taskId");
      const target = field("subject") || view.tasks.find((task) => task.id === id)?.subject || (id ? `#${id}` : "");
      return label(taskAction(step.name, input?.status) ?? step.name, target);
    }
    case "TaskList":
      return t("查看任务");
    case "TodoWrite":
      return t("更新任务");
    case "Task":
    case "Agent":
      return label(t("子 Agent"), field("description"));
    default:
      return key ? label(step.name, field(key)) : step.name;
  }
}
