import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n";
import { agent, describeError } from "../../agent/client";
import { Modal } from "../../design/Overlays";
import { Button, Spinner } from "../../design/primitives";
import { modelLabel } from "../../lib/modelChoices";
import { resumeWithModel, skipSessionRecovery } from "../../state/actions";
import { useSettings } from "../../state/settings";
import { type ResumeModelRequest, useUi } from "../../state/ui";
import { useWorkspaces } from "../../state/workspaces";

export function ResumeModelDialog() {
  const request = useUi((s) => s.resumeModel);
  const workspaceId = useWorkspaces((s) => s.activeId);
  const settingsOpen = useSettings((s) => s.open);
  if (!request || workspaceId !== request.workspaceId || settingsOpen) return null;
  return <Recovery key={`${request.workspaceId}:${request.sessionId}`} request={request} />;
}

function Recovery({ request }: { request: ResumeModelRequest }) {
  const [models, setModels] = useState<{ id: string; label: string }[] | null>(null);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    setModels(null);
    setLoadError(null);
    void agent.call(request.workspaceId, "config/read", {}).then(
      (config) => {
        if (!current) return;
        const next = Object.entries(config.models.profiles).map(([id, profile]) => ({ id, label: [...new Set([modelLabel(profile), id])].join(" · ") }));
        setModels(next);
        setSelected((value) => (next.some((m) => m.id === value) ? value : ""));
      },
      (cause: unknown) => {
        if (current) setLoadError(describeError(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [request.workspaceId, revision]);

  const close = () => {
    if (!busy) useUi.setState({ resumeModel: null });
  };
  const configure = () => useSettings.getState().openSettings("models");
  const confirm = async () => {
    if (busy || !models?.some((m) => m.id === selected)) return;
    setBusy(true);
    setError(await resumeWithModel(request, selected));
    setBusy(false);
  };
  const empty = models?.length === 0;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && close()}
      title={t("选择模型后继续会话")}
      description={t("原来的模型配置已不可用。选择一个模型继续，历史消息会保留。")}
      width={520}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" disabled={busy} onClick={() => void skipSessionRecovery(request)}>
            {t("新建会话")}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={close}>
            {t("取消")}
          </Button>
          {empty ? (
            <Button variant="primary" onClick={configure}>
              {t("去配置模型")}
            </Button>
          ) : (
            <Button variant="primary" disabled={busy || !models?.some((m) => m.id === selected)} onClick={() => void confirm()}>
              {busy ? t("正在恢复…") : t("恢复会话")}
            </Button>
          )}
        </>
      }
    >
      <div data-session-model-recovery className="space-y-4 pb-1">
        <div className="rounded-xl border border-line bg-surface px-3.5 py-3">
          <div className="truncate text-[13px] font-medium text-fg" title={request.title}>
            {request.title}
          </div>
          <div className="mt-1.5 flex items-baseline gap-2 text-[12px] text-fg-3">
            <span className="shrink-0">{t("原模型")}</span>
            <span className="break-all font-mono text-fg-2">{request.savedModel || t("未记录")}</span>
          </div>
        </div>
        {loadError ? (
          <div role="alert" className="text-[13px] leading-relaxed text-danger">
            {t("无法读取模型列表：{error}", { error: loadError })}
            <Button size="sm" className="mt-2" onClick={() => setRevision((v) => v + 1)}>
              {t("重试")}
            </Button>
          </div>
        ) : !models ? (
          <div role="status" className="flex items-center gap-2 py-2 text-[13px] text-fg-3">
            <Spinner />
            {t("正在读取模型配置…")}
          </div>
        ) : empty ? (
          <p role="status" className="text-[13px] leading-relaxed text-fg-2">
            {t("还没有可用的模型配置。添加模型后，返回这里继续恢复。")}
          </p>
        ) : (
          <div>
            <label htmlFor="resume-model" className="mb-1.5 block text-[12px] font-medium text-fg-2">
              {t("继续使用的模型")}
            </label>
            <select
              id="resume-model"
              value={selected}
              disabled={busy}
              onChange={(event) => {
                setSelected(event.target.value);
                setError(null);
              }}
              className="h-10 w-full rounded-[10px] border border-line bg-surface px-3 text-[13px] text-fg outline-none focus:border-accent disabled:opacity-50"
            >
              <option value="">{t("请选择已配置的模型")}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            <div className="mt-2 flex items-start justify-between gap-3">
              <p className="text-[11.5px] leading-relaxed text-fg-3">{t("只更改这个会话的模型，下次打开时沿用。")}</p>
              <button type="button" disabled={busy} onClick={configure} className="shrink-0 text-[11.5px] text-accent hover:underline">
                {t("管理模型")}
              </button>
            </div>
          </div>
        )}
        {error && (
          <div role="alert" className="text-[12.5px] leading-relaxed text-danger">
            {error}
            <Button
              size="sm"
              className="mt-2"
              onClick={() => {
                setError(null);
                setRevision((v) => v + 1);
              }}
            >
              {t("刷新模型列表")}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
