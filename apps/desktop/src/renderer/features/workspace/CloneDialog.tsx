import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n";
import { describeError } from "../../agent/client";
import { Modal } from "../../design/Overlays";
import { Button, Spinner } from "../../design/primitives";
import { desktop } from "../../lib/desktop";
import { shortPath } from "../../lib/format";
import { openAddedWorkspace } from "../../state/actions";
import { useUi } from "../../state/ui";
import { useActiveWorkspace } from "../../state/workspaces";

/** The folder name git picks for an address; the main process makes the same choice. */
const nameOf = (url: string) =>
  (
    url
      .trim()
      .replace(/[\\/]+$/, "")
      .split(/[\\/:]/)
      .pop() ?? ""
  ).replace(/\.git$/i, "");

const join = (parent: string, name: string) => `${parent.replace(/[\\/]+$/, "")}${parent.includes("\\") && !parent.includes("/") ? "\\" : "/"}${name}`;

const parentOf = (path: string) => path.replace(/[\\/][^\\/]+[\\/]?$/, "") || path;

/** Clone a Git repository into a chosen folder, then open it as a workspace. */
export function CloneDialog() {
  const open = useUi((s) => s.cloning);
  const setCloning = useUi((s) => s.setCloning);
  const home = useUi((s) => s.appInfo?.home ?? "");
  const active = useActiveWorkspace();
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState("");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setUrl("");
    setError("");
    setProgress("");
    // Next to the current project is where a second checkout usually goes.
    setParent((p) => p || (active ? parentOf(active.path) : home));
    requestAnimationFrame(() => input.current?.focus());
  }, [open, active, home]);

  useEffect(() => desktop.workspaces.onCloneProgress(({ line }) => setProgress(line)), []);

  const name = nameOf(url);
  const target = name && parent ? join(parent, name) : "";

  const clone = async () => {
    if (!url.trim() || !parent || running) return;
    setRunning(true);
    setError("");
    setProgress(t("正在连接…"));
    try {
      const workspace = await desktop.workspaces.clone(url.trim(), parent);
      setCloning(false);
      await openAddedWorkspace(workspace.id);
      useUi.getState().toast(t("已克隆 {name}", { name: workspace.name }), "success");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setRunning(false);
    }
  };

  const close = (next: boolean) => {
    if (next) return;
    if (running) void desktop.workspaces.cancelClone();
    setCloning(false);
  };

  return (
    <Modal
      open={open}
      onOpenChange={close}
      title={t("克隆仓库")}
      description={t("填写 Git 地址，克隆到本地后作为工作区打开。私有仓库需要本机的 git 已经配置好凭据。")}
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={() => close(false)}>
            {running ? t("停止克隆") : t("取消")}
          </Button>
          <Button variant="primary" disabled={!name || !parent || running} onClick={() => void clone()}>
            {running && <Spinner />}
            {running ? t("正在克隆…") : t("克隆")}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3 pb-1"
        onSubmit={(e) => {
          e.preventDefault();
          void clone();
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-fg-2">{t("仓库地址")}</span>
          <input
            ref={input}
            value={url}
            disabled={running}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/owner/repo.git"
            spellCheck={false}
            className="h-9 w-full rounded-[9px] border border-line bg-surface px-2.5 font-mono text-[12.5px] text-fg outline-none transition-colors placeholder:text-fg-4 focus:border-accent-line focus:bg-canvas disabled:opacity-60"
          />
        </label>
        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-fg-2">{t("保存到")}</span>
          <div className="flex items-center gap-2">
            <span
              title={parent}
              className="min-w-0 flex-1 truncate rounded-[9px] border border-line bg-surface-2/50 px-2.5 py-2 font-mono text-[12px] text-fg-2"
            >
              {parent ? shortPath(parent, home) : t("还没选择文件夹")}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={running}
              onClick={() =>
                void desktop.workspaces.pickParent().then((picked) => {
                  if (picked) setParent(picked);
                })
              }
            >
              <FolderOpen />
              {t("选择…")}
            </Button>
          </div>
          {target && <p className="text-[11.5px] text-fg-3">{t("将创建 {path}", { path: shortPath(target, home) })}</p>}
        </div>
        {running && progress && (
          <p aria-live="polite" className="truncate rounded-lg bg-surface-2/60 px-2.5 py-2 font-mono text-[11px] text-fg-3">
            {progress}
          </p>
        )}
        {error && (
          <pre
            role="alert"
            className="scroll-thin max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-danger/30 bg-danger/5 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-danger"
          >
            {error}
          </pre>
        )}
      </form>
    </Modal>
  );
}
