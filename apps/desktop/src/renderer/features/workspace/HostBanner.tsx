import { CircleAlert, KeyRound, Plug, ShieldAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { WorkspaceInfo } from "../../../shared/contract";
import { shown, t } from "../../../shared/i18n";
import { Button, cn, Spinner } from "../../design/primitives";
import { restartAgent, trustWorkspace } from "../../state/actions";
import { reconnectMcpServer, useCustomize } from "../../state/customize";
import { setWorkspaceTrust, useSettings } from "../../state/settings";
import { useUi } from "../../state/ui";
import { hostStatusOf, useRuntime } from "../../state/workspaces";
import { failedMcpServers, modelProblem } from "./attention";

type Tone = "danger" | "warning" | "info";

const TONES: Record<Tone, { box: string; icon: string }> = {
  danger: { box: "border-danger/30 bg-danger/8", icon: "text-danger" },
  warning: { box: "border-warning/30 bg-warning/8", icon: "text-warning" },
  info: { box: "border-line bg-surface", icon: "text-fg-3" },
};

function Banner({
  tone,
  icon,
  title,
  detail,
  children,
  className,
  role = "status",
}: {
  tone: Tone;
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
  className?: string;
  role?: "status" | "alert";
}) {
  return (
    <div role={role} className={cn("flex items-center gap-3 rounded-xl border px-4 py-3", TONES[tone].box, className)}>
      <span className={cn("flex shrink-0 [&_svg]:size-4", TONES[tone].icon)}>{icon}</span>
      <div className="min-w-0 flex-1 text-[12.5px] leading-[1.55] text-fg-2">
        <span className="font-medium text-fg">{title}</span>
        {detail && <span className="block break-words text-[12px] text-fg-3">{detail}</span>}
      </div>
      {children}
    </div>
  );
}

/** True once `on` has held for `ms`, so a state that passes quickly never flashes. */
function useAfter(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) return setLate(false);
    const timer = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && late;
}

/**
 * What needs attention before or during a conversation in the workspace: its
 * Agent process starting, failing to start or stopped; the workspace not
 * trusted; no usable model credentials; MCP servers that failed. `agent`
 * picks the process (unset: the default Agent's); `model` is the profile a
 * message would use (unset: the workspace default).
 */
export function HostBanner({ workspace, agent, model, className }: { workspace: WorkspaceInfo; agent?: string; model?: string; className?: string }) {
  const runtime = useRuntime(workspace.id);
  const status = hostStatusOf(runtime, agent);
  const slowStart = useAfter(status.state === "starting", 800);
  // The settings page re-reads the configuration after each write; prefer its copy when it is this workspace's.
  const settingsConfig = useSettings((s) => (s.workspaceId === workspace.id ? s.config : null));
  const customizeConfig = useCustomize((s) => s.configs[workspace.id]);
  const inventory = useCustomize((s) => s.inventories[workspace.id]);
  const dismissed = useUi((s) => s.dismissed);
  const dismiss = useUi((s) => s.dismiss);

  if (status.state === "crashed") {
    if (status.beforeReady)
      return (
        <Banner tone="danger" role="alert" icon={<CircleAlert />} title={t("Agent 进程没能启动。")} detail={shown(status.message)} className={className}>
          <Button size="sm" variant="ghost" onClick={() => useSettings.getState().openSettings("runtime")}>
            {t("进程设置")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void restartAgent(workspace.id)}>
            {t("重新启动")}
          </Button>
        </Banner>
      );
    return (
      <Banner
        tone="danger"
        role="alert"
        icon={<CircleAlert />}
        title={status.restarting ? t("Agent 进程退出了，正在重新启动。") : t("Agent 进程已停止。")}
        detail={shown(status.message)}
        className={className}
      >
        {status.restarting ? (
          <Spinner />
        ) : (
          <Button size="sm" variant="outline" onClick={() => void restartAgent(workspace.id)}>
            {t("重新启动")}
          </Button>
        )}
      </Banner>
    );
  }

  if (status.state === "starting")
    return slowStart ? (
      <Banner tone="info" icon={<Spinner />} title={t("Agent 进程正在启动…")} detail={t("启动完成后就可以发送消息")} className={className} />
    ) : null;

  if (status.state !== "ready") return null;

  const banners: ReactNode[] = [];
  if (status.trust === "persisted" && !status.init.workspace.projectTrusted && status.init.workspace.ignoredProjectConfig.length > 0)
    banners.push(
      <Banner
        key="trust"
        tone="warning"
        icon={<ShieldAlert />}
        title={t("这个工作区还没有被信任。")}
        detail={t("项目里的设置、hooks、MCP 服务器和 .env 凭据都不会生效。被忽略的：{ignored}", {
          ignored: status.init.workspace.ignoredProjectConfig.join(t("、")),
        })}
      >
        <Button size="sm" variant="ghost" onClick={() => void trustWorkspace(workspace.id)}>
          {t("仅本次")}
        </Button>
        <Button size="sm" variant="outline" onClick={() => void setWorkspaceTrust(workspace.id, true)}>
          {t("始终信任")}
        </Button>
      </Banner>,
    );

  const problem = modelProblem(settingsConfig ?? customizeConfig, model);
  if (problem)
    banners.push(
      <Banner key="model" tone="warning" icon={<KeyRound />} title={problem.title} detail={problem.detail}>
        <Button size="sm" variant="outline" onClick={() => useSettings.getState().openSettings("models")}>
          {t("去设置模型")}
        </Button>
      </Banner>,
    );

  const failed = failedMcpServers(inventory);
  const failedKey = `mcp:${workspace.id}:${failed.map((s) => s.name).join(",")}`;
  if (failed.length > 0 && !dismissed[failedKey]) {
    const [first] = failed;
    banners.push(
      <Banner
        key="mcp"
        tone="warning"
        icon={<Plug />}
        title={
          failed.length === 1
            ? t("MCP 服务器 {name} 连接失败，它的工具这次用不了。", { name: first!.name })
            : t("{count} 个 MCP 服务器连接失败，它们的工具这次用不了。", { count: failed.length })
        }
        detail={failed.length === 1 ? first!.error : failed.map((s) => s.name).join(t("、"))}
      >
        <Button size="sm" variant="ghost" onClick={() => dismiss(failedKey)}>
          {t("忽略")}
        </Button>
        {failed.length === 1 ? (
          <Button size="sm" variant="outline" onClick={() => void reconnectMcpServer(first!.name)}>
            {t("重新连接")}
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => useCustomize.getState().openCustomize("mcp")}>
            {t("查看")}
          </Button>
        )}
      </Banner>,
    );
  }

  if (banners.length === 0) return null;
  return <div className={cn("flex flex-col gap-2", className)}>{banners}</div>;
}
