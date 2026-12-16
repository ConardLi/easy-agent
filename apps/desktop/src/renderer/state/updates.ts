import { create } from "zustand";
import type { UpdateStatus } from "../../shared/contract";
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
      return status.reason || "这个版本不支持自动更新";
    case "idle":
      return "";
    case "checking":
      return "正在检查更新…";
    case "latest":
      return "已是最新版本";
    case "downloading":
      return `正在下载 ${status.version}（${status.percent}%）`;
    case "ready":
      return `${status.version} 已下载，重启后安装`;
    case "error":
      return `检查更新失败：${status.message}`;
  }
}
