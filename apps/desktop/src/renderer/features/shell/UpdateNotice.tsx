import { Download } from "lucide-react";
import { useState } from "react";
import { Button } from "../../design/primitives";
import { useUpdates } from "../../state/updates";

/** Shown once a new version is downloaded; it installs when the app restarts. */
export function UpdateNotice() {
  const status = useUpdates((s) => s.status);
  const install = useUpdates((s) => s.install);
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (status.state !== "ready" || dismissed === status.version) return null;
  return (
    <div
      role="status"
      className="fixed bottom-5 right-5 z-[70] flex items-center gap-3 rounded-xl border border-line bg-elevated py-2 pl-3 pr-2 text-[12.5px] text-fg shadow-pop"
    >
      <Download className="size-4 text-accent" />
      <span>新版本 {status.version} 已下载</span>
      <Button size="sm" variant="ghost" onClick={() => setDismissed(status.version)}>
        稍后
      </Button>
      <Button size="sm" onClick={() => void install()}>
        重启并更新
      </Button>
    </div>
  );
}
