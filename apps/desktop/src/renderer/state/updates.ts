import { create } from "zustand";
import type { UpdateStatus } from "../../shared/contract";
import { t } from "../../shared/i18n";
import { desktop } from "../lib/desktop";

interface UpdatesState {
  status: UpdateStatus;
  check(): Promise<void>;
  install(): Promise<void>;
}

/** Mirror of the main process's update status; the main process checks, downloads, and installs. */
export const useUpdates = create<UpdatesState>()((set) => ({
  status: { state: "idle" },
  async check() {
    set({ status: await desktop.updates.check() });
  },
  async install() {
    await desktop.updates.install();
  },
}));

void desktop.updates.status().then((status) => useUpdates.setState({ status }));
desktop.updates.onChange((status) => useUpdates.setState({ status }));

/** One line for the About page. */
export function describeUpdate(status: UpdateStatus): string {
  switch (status.state) {
    case "unsupported":
      return status.reason || t("这个版本不支持自动更新");
    case "idle":
      return "";
    case "checking":
      return t("正在检查更新…");
    case "latest":
      return t("已是最新版本");
    case "downloading":
      return t("正在下载 {version}（{percent}%）", { version: status.version, percent: status.percent });
    case "ready":
      return t("{version} 已下载，重启后安装", { version: status.version });
    case "error":
      return t("检查更新失败：{error}", { error: status.message });
  }
}
