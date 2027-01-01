import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { SessionState } from "../../../shared/agent";
import { t } from "../../../shared/i18n";
import { describeError } from "../../agent/client";
import { Modal } from "../../design/Overlays";
import { Button, Spinner } from "../../design/primitives";
import { previewYolo, revokeGrant } from "../../state/actions";
import { useActiveView } from "../../state/sessions";

type Scope = NonNullable<SessionState["permissionScope"]>;

function blockedReason(reason: string) {
  switch (reason) {
    case "Managed policy sets the permission mode.":
      return t("管理员已指定权限模式，无法开启 YOLO。");
    case "YOLO requires a trusted workspace.":
      return t("请先在设置中信任此工作区，再开启 YOLO。");
    case "Cannot verify workspace trust or sandbox settings.":
      return t("无法核实工作区信任状态或沙箱设置。");
    default:
      return reason;
  }
}

function AccessDetails({ scope }: { scope: Scope }) {
  const rows: [string, string[]][] = [[t("文件工具可访问"), scope.fileRoots]];
  if (scope.sandboxEnabled) {
    rows.push(
      [t("命令可写入"), scope.allowWrite.length ? scope.allowWrite : [t("无可写目录")]],
      [t("禁止写入"), scope.denyWrite],
      [t("禁止读取"), scope.denyRead],
      [t("命令可访问的域名"), scope.allowedDomains.length ? scope.allowedDomains : [t("未指定允许列表，仍受网络策略限制")]],
      [t("禁止访问的域名"), scope.deniedDomains],
    );
  }
  return (
    <div className="space-y-3 text-[13px]">
      <div className="flex items-start gap-2 rounded-xl bg-warning/10 px-3 py-2.5 text-warning">
        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
        <span>
          {scope.sandboxEnabled
            ? t("沙箱已开启。以下命令限制仅适用于受沙箱管理的 Shell。")
            : t("命令沙箱未开启。命令可使用系统账户的文件及网络权限，影响范围可能超出工作区。")}
        </span>
      </div>
      <div className="flex items-baseline gap-3">
        <span className="shrink-0 text-fg-3">{t("工作目录")}</span>
        <span className="min-w-0 break-all font-mono text-xs leading-5 text-fg">{scope.workspace}</span>
      </div>
      <details className="rounded-xl border border-line">
        <summary className="cursor-pointer rounded-xl px-3 py-2 text-fg-2 hover:bg-surface-2">{t("文件与命令权限详情")}</summary>
        <dl className="scroll-thin max-h-[32vh] divide-y divide-line overflow-y-auto border-t border-line px-3">
          {rows
            .filter(([, values]) => values.length)
            .map(([label, values]) => (
              <div key={label} className="grid grid-cols-[minmax(90px,30%)_1fr] items-baseline gap-3 py-2">
                <dt className="text-fg-3">{label}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-all font-mono text-xs leading-5 text-fg">{values.join("\n")}</dd>
              </div>
            ))}
        </dl>
      </details>
      <p className="leading-relaxed text-fg-2">{t("管理策略和拒绝规则仍然生效。你可以随时切换回询问模式。新建或恢复会话时需要重新开启。")}</p>
      {scope.yoloBlockedReason && (
        <p role="alert" className="text-danger">
          {blockedReason(scope.yoloBlockedReason)}
        </p>
      )}
    </div>
  );
}

type Preview = Awaited<ReturnType<typeof previewYolo>>;

export function YoloConfirmation({
  workspaceId,
  sessionId,
  onClose,
  onDraftActivated,
}: {
  workspaceId: string;
  sessionId: string | null;
  onClose: () => void;
  onDraftActivated: () => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    let current: Preview | undefined;
    void Promise.resolve()
      .then(() => (alive ? previewYolo(workspaceId, sessionId) : undefined))
      .then(
        (value) => {
          if (!value) return;
          if (!alive) return void value.discard();
          current = value;
          setPreview(value);
          if (!value.scope) setError(t("未能确认当前会话的访问范围。"));
        },
        (cause: unknown) => {
          if (alive) setError(describeError(cause));
        },
      );
    return () => {
      alive = false;
      void current?.discard();
    };
  }, [workspaceId, sessionId]);
  const confirm = async () => {
    if (!preview?.scope || saving || error) return;
    setSaving(true);
    try {
      if (await preview.confirm()) {
        if (!sessionId) onDraftActivated();
      }
      onClose();
    } catch (cause) {
      setError(describeError(cause));
      setSaving(false);
    }
  };
  return (
    <Modal
      open
      onOpenChange={(open) => !open && !saving && onClose()}
      title={t("为本次会话开启 YOLO？")}
      description={t("Agent 可以直接修改文件和执行命令，跳过常规审批。切换模式不会改变沙箱范围。")}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={saving || !preview?.scope || !!preview.scope.yoloBlockedReason || !!error} onClick={() => void confirm()}>
            {t("仅本次会话开启")}
          </Button>
        </>
      }
    >
      {preview?.scope ? <AccessDetails scope={preview.scope} /> : !error && <Spinner />}
      {preview?.pending && <p className="mt-2 text-xs text-fg-2">{t("已有的审批请求仍需单独处理。")}</p>}
      {error && (
        <p role="alert" className="mt-2 break-words text-sm text-danger">
          {error}
        </p>
      )}
    </Modal>
  );
}

export function SessionGrants({ onClose }: { onClose: () => void }) {
  const view = useActiveView();
  if (!view) return null;
  const active = view.permissionMode === "auto" || view.permissionMode === "default";
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("本会话授权")}
      description={
        active ? t("仅在询问和自动模式下生效。会话关闭后清除，拒绝规则始终优先。") : t("当前模式未使用这些授权。切回询问或自动模式时恢复，关闭会话后清除。")
      }
      footer={
        <Button variant="outline" onClick={onClose}>
          {t("完成")}
        </Button>
      }
    >
      {view.permissionGrants?.length ? (
        <ul className="divide-y divide-line">
          {view.permissionGrants.map((grant) => (
            <li key={grant.id} className="flex items-center gap-3 py-3 text-[13px]">
              <ShieldCheck className="size-4 shrink-0 text-fg-3" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{grant.toolName}</div>
                <div className="whitespace-pre-wrap break-all font-mono text-xs text-fg-2">{grant.target}</div>
                <div className="mt-1 break-all text-xs text-fg-3">
                  {t("工作目录")} · {grant.cwd}
                </div>
              </div>
              <Button variant="outline" onClick={() => void revokeGrant(view.id, grant.id)}>
                {t("撤销授权")}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="py-4 text-center text-sm text-fg-3">{t("本会话没有保留的授权")}</p>
      )}
    </Modal>
  );
}
