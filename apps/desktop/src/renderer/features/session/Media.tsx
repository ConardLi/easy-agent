import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { createContext, type ReactElement, type ReactNode, useContext, useEffect, useState } from "react";
import { t } from "../../../shared/i18n";
import { mediaDestination } from "../../../shared/workspaceMedia";
import { IconButton, Spinner } from "../../design/primitives";
import { desktop } from "../../lib/desktop";
import { useRuntime, useWorkspaces } from "../../state/workspaces";

// The active workspace can change before the previous conversation unmounts.
// A relative path must always belong to the conversation that supplied it.
export const MediaWorkspace = createContext<string | null>(null);

function Preview({ title, trigger, children }: { title: string; trigger: ReactElement; children: ReactNode }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay-in fixed inset-0 z-[90] bg-black/50 backdrop-blur-[3px]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="dialog-in fixed left-1/2 top-1/2 z-[91] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-elevated p-3 shadow-pop outline-none"
        >
          <div className="mb-2 flex items-center justify-between gap-4 pl-1.5">
            <Dialog.Title className="truncate text-[13px] font-medium text-fg">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <IconButton aria-label={t("关闭")}>
                <X />
              </IconButton>
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Failed({ title, retry }: { title: string; retry?: () => void }) {
  return (
    <span className="inline-flex max-w-full items-center gap-2 rounded-lg border border-line px-2.5 py-1 text-[13px] text-fg-2">
      <span className="truncate">{title}</span>
      <span className="shrink-0">{t("无法预览此文件")}</span>
      {retry && (
        <button type="button" className="shrink-0 text-accent" onClick={retry}>
          {t("重试")}
        </button>
      )}
    </span>
  );
}

const full = "mx-auto max-h-[75vh] max-w-[85vw] rounded-lg object-contain";

// SVG stays in an image context, including when enlarged. Never navigate to
// a model-supplied URL or mount its bytes in the application's DOM.
export function ImagePreview({ src, alt, thumbnail, onError }: { src: string; alt: string; thumbnail?: boolean; onError?: () => void }) {
  const [failed, setFailed] = useState(false);
  if (failed || (thumbnail && !/^data:image\/(?:png|jpeg|webp|gif);base64,/.test(src))) return <Failed title={alt} />;
  const trigger = (
    <button type="button" className="max-w-full cursor-zoom-in align-middle" aria-label={t("查看原图")}>
      <img
        alt={alt}
        src={src}
        onError={onError ?? (() => setFailed(true))}
        className={
          thumbnail
            ? "h-24 w-36 rounded-xl border border-line bg-surface object-contain"
            : "max-h-[420px] max-w-full rounded-xl border border-line object-contain"
        }
      />
    </button>
  );
  return (
    <Preview title={alt} trigger={trigger}>
      <img alt={alt} src={src} className={full} />
    </Preview>
  );
}

function LoadedMedia({ id, source, alt, video, inline }: { id: string; source: string; alt: string; video: boolean; inline: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let url: string | undefined;
    void desktop.workspaces
      .media(id, source)
      .then((data) => {
        if (!alive) return;
        if (!data) return setFailed(true);
        url = URL.createObjectURL(new Blob([data.bytes], { type: data.mimeType }));
        setSrc(url);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, source, attempt]);
  if (failed)
    return (
      <Failed
        title={alt}
        retry={() => {
          setFailed(false);
          setSrc(null);
          setAttempt(attempt + 1);
        }}
      />
    );
  if (!src)
    return (
      <span className="inline-flex items-center gap-1 text-sm text-fg-3">
        <Spinner />
        {t("正在处理")}
      </span>
    );
  const error = () => setFailed(true);
  if (video) return <video controls muted playsInline className={full} src={src} onError={error} />;
  return inline ? <ImagePreview src={src} alt={alt} onError={error} /> : <img src={src} alt={alt} className={full} onError={error} />;
}

export function WorkspaceMedia({ source, alt, link }: { source: string; alt: string; link?: ReactNode }) {
  const id = useContext(MediaWorkspace);
  const active = useWorkspaces((s) => s.activeId === id);
  const { status } = useRuntime(id ?? undefined);
  const media = mediaDestination(source);
  const inline = link === undefined;
  if (!id || !active || !media || (media.video && inline)) return <Failed title={alt} />;
  const preview =
    status.state === "ready" && status.init.workspace.projectTrusted ? (
      <LoadedMedia key={`${id}:${source}`} id={id} source={source} video={media.video} alt={alt} inline={inline} />
    ) : (
      <Failed title={status.state === "ready" ? t("工作区未信任") : t("Agent 未启动")} />
    );
  if (inline) return preview;
  return (
    <Preview
      title={alt}
      trigger={
        <button type="button" className="text-accent underline decoration-[var(--accent-line)] underline-offset-[3px]">
          {link}
        </button>
      }
    >
      {preview}
    </Preview>
  );
}
