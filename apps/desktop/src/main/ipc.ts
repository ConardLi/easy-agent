import { userInfo } from "node:os";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import type { AgentMethod } from "../shared/agent";
import { type AppInfo, IPC, type Prefs, type WorkspacePatch } from "../shared/contract";
import { t } from "../shared/i18n";
import type { HostManager } from "./agent/hosts";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { systemLocale } from "./locale";
import { captureScreenRegion } from "./services/capture";
import { installSkill, listFiles, previewSkill, readText, setMcpJsonServer, skillFolderToRemove, writeText } from "./services/customize";
import { searchFiles } from "./services/files";
import { readWorkspaceMedia } from "./services/workspaceMedia";
import { type CloneJob, cloneRepository } from "./services/clone";
import { customEditor, findEditors, openInEditor, resolveEditor } from "./services/editors";
import { currentBranch } from "./services/git";
import { setWaitingBadge } from "./services/badge";
import type { PrefsStore } from "./services/prefs";
import type { SecretStore } from "./services/secrets";
import type { UpdateService } from "./services/updates";
import type { WorkspaceStore } from "./services/workspaces";

function appInfo(): AppInfo {
  let userName = "";
  try {
    userName = userInfo().username;
  } catch {}
  return {
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
    userName,
    systemLocale: systemLocale(),
    home: homedir(),
  };
}

const asString = (value: unknown) => (typeof value === "string" ? value : "");

/** An export inlines its prompt files (256 KiB each at most); anything far larger is not one. */
const MAX_IMPORT_BYTES = 4 * 1024 * 1024;

export function registerIpc({
  prefs,
  workspaces,
  hosts,
  secrets,
  updates,
}: {
  prefs: PrefsStore;
  workspaces: WorkspaceStore;
  hosts: HostManager;
  secrets: SecretStore;
  updates: UpdateService;
}): void {
  ipcMain.handle(IPC.appInfo, () => appInfo());
  ipcMain.handle(IPC.appCaptureScreen, () => captureScreenRegion());
  ipcMain.handle(IPC.appSaveText, async (event, defaultName: unknown, text: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = { defaultPath: asString(defaultName).replace(/[/\\]/g, "-") || "export.md" };
    const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (picked.canceled || !picked.filePath) return null;
    await writeFile(picked.filePath, asString(text), "utf8");
    return picked.filePath;
  });
  ipcMain.handle(IPC.appOpenPath, async (_event, path: unknown) => {
    const target = asString(path).replace(/^~(?=$|[\\/])/, homedir());
    if (target) await shell.openPath(isAbsolute(target) ? target : join(homedir(), target));
  });
  ipcMain.handle(IPC.appOpenExternal, async (_event, url: unknown) => {
    const link = asString(url);
    if (/^https:\/\/[^\s]+$/.test(link)) await shell.openExternal(link);
  });
  ipcMain.handle(IPC.appEditors, () => {
    const installed = findEditors();
    return { installed, current: resolveEditor(prefs.get().editor, installed) };
  });
  ipcMain.handle(IPC.appPickEditor, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const mac = process.platform === "darwin";
    const options = {
      title: t("选择编辑器"),
      defaultPath: mac ? "/Applications" : undefined,
      properties: ["openFile"] as "openFile"[],
      ...(mac ? { filters: [{ name: t("应用"), extensions: ["app"] }] } : {}),
    };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = picked.filePaths[0];
    return picked.canceled || !path ? null : customEditor(path);
  });
  ipcMain.handle(IPC.appOpenInEditor, async (_event, id: unknown) => {
    const workspace = workspaces.find(asString(id));
    if (!workspace) throw new Error(t("没有这个工作区"));
    const editor = resolveEditor(prefs.get().editor, findEditors());
    if (!editor) return false;
    await openInEditor(editor, workspace.path);
    return true;
  });
  ipcMain.handle(IPC.appSetBadge, (event, count: unknown) => {
    const value = typeof count === "number" && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    setWaitingBadge(BrowserWindow.fromWebContents(event.sender), value);
  });
  ipcMain.handle(IPC.updatesStatus, () => updates.status);
  ipcMain.handle(IPC.updatesCheck, () => updates.check());
  ipcMain.handle(IPC.updatesInstall, () => updates.install());
  ipcMain.handle(IPC.secretsList, () => secrets.list());
  ipcMain.handle(IPC.secretsSet, (_event, name: unknown, value: unknown) => {
    const key = asString(name);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) throw new Error("Invalid secret name");
    return secrets.set(key, typeof value === "string" && value ? value : null);
  });
  ipcMain.handle(IPC.prefsGet, () => prefs.get());
  // Everything below comes from the renderer, so values are checked before use.
  ipcMain.handle(IPC.prefsUpdate, (_event, patch: Partial<Prefs>) => prefs.update(patch && typeof patch === "object" ? patch : {}));

  ipcMain.handle(IPC.workspacesGet, () => workspaces.get());
  ipcMain.handle(IPC.workspacesOpenFolder, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = { title: t("打开文件夹"), properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = picked.filePaths[0];
    return picked.canceled || !path ? null : workspaces.add(path);
  });
  ipcMain.handle(IPC.workspacesPickParent, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = { title: t("克隆到哪个文件夹"), properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = picked.filePaths[0];
    return picked.canceled || !path ? null : path;
  });
  // One clone at a time; the dialog that starts it stays open until it ends.
  let clone: CloneJob | null = null;
  ipcMain.handle(IPC.workspacesClone, async (event, url: unknown, parent: unknown) => {
    const folder = asString(parent);
    if (!isAbsolute(folder)) throw new Error(t("选一个保存的位置"));
    if (clone) throw new Error(t("已经有一个仓库在克隆"));
    const job = cloneRepository(asString(url), folder, (line) => {
      if (!event.sender.isDestroyed()) event.sender.send(IPC.workspacesCloneProgress, { line });
    });
    clone = job;
    try {
      return await workspaces.add(await job.done);
    } finally {
      if (clone === job) clone = null;
    }
  });
  ipcMain.handle(IPC.workspacesCloneCancel, () => clone?.cancel());
  ipcMain.handle(IPC.workspacesActivate, (_event, id: unknown) => workspaces.activate(asString(id)));
  ipcMain.handle(IPC.workspacesRemove, async (_event, id: unknown) => {
    await hosts.stop(asString(id));
    await workspaces.remove(asString(id));
  });
  ipcMain.handle(IPC.workspacesUpdate, (_event, id: unknown, patch: WorkspacePatch) =>
    workspaces.update(asString(id), patch && typeof patch === "object" ? patch : {}),
  );
  ipcMain.handle(IPC.workspacesBranch, (_event, id: unknown) => {
    const workspace = workspaces.find(asString(id));
    return workspace ? currentBranch(workspace.path) : null;
  });

  ipcMain.handle(IPC.workspacesFiles, (_event, id: unknown, query: unknown) => {
    const workspace = workspaces.find(asString(id));
    return workspace ? searchFiles(workspace.path, asString(query).slice(0, 200)) : [];
  });
  ipcMain.handle(IPC.workspacesMedia, async (_event, id: unknown, source: unknown) => {
    const workspace = workspaces.find(asString(id));
    if (!workspace) return null;
    const allowed = () => workspaces.get().activeId === workspace.id && hosts.isTrusted(workspace.id);
    if (!allowed()) return null;
    const media = await readWorkspaceMedia(workspace.path, asString(source));
    return allowed() ? media : null;
  });

  ipcMain.handle(IPC.agentStart, (_event, id: unknown) => hosts.start(asString(id)));
  ipcMain.handle(IPC.agentRestart, (_event, id: unknown, trust: unknown) => hosts.restart(asString(id), trust === "session" ? "session" : "persisted"));
  ipcMain.handle(IPC.agentCall, (_event, id: unknown, method: unknown, params: unknown) =>
    hosts.call(asString(id), asString(method) as AgentMethod, (params && typeof params === "object" ? params : {}) as never),
  );
  ipcMain.handle(IPC.agentSnapshot, (_event, id: unknown, sessionId: unknown) => hosts.snapshot(asString(id), asString(sessionId)));
  ipcMain.handle(IPC.agentOpenSessions, (_event, id: unknown) => hosts.openSessions(asString(id)));
  ipcMain.handle(IPC.agentRestartAgents, (_event, id: unknown, agents: unknown) =>
    hosts.restartAgents(asString(id), Array.isArray(agents) ? agents.filter((a): a is string => typeof a === "string") : []),
  );
  ipcMain.handle(IPC.agentPickImport, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = { title: t("导入 Agent"), properties: ["openFile"] as "openFile"[], filters: [{ name: "Agent", extensions: ["json"] }] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = picked.filePaths[0];
    if (picked.canceled || !path) return null;
    if ((await stat(path)).size > MAX_IMPORT_BYTES) throw new Error(t("文件太大，不像是导出的 Agent"));
    try {
      return { file: basename(path), data: JSON.parse(await readFile(path, "utf8")) as unknown };
    } catch {
      throw new Error(t("{file} 不是 JSON 文件", { file: basename(path) }));
    }
  });

  const workspacePath = (id: unknown): string => {
    const workspace = workspaces.find(asString(id));
    if (!workspace) throw new Error(t("没有这个工作区"));
    return workspace.path;
  };
  ipcMain.handle(IPC.customizeRead, (_event, id: unknown, path: unknown) => readText(workspacePath(id), asString(path)));
  ipcMain.handle(IPC.customizeWrite, (_event, id: unknown, path: unknown, content: unknown) => writeText(workspacePath(id), asString(path), asString(content)));
  ipcMain.handle(IPC.customizeList, (_event, id: unknown, dir: unknown) => listFiles(workspacePath(id), asString(dir)));
  ipcMain.handle(IPC.customizePickSkill, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = { title: t("选择技能文件夹"), properties: ["openDirectory"] as "openDirectory"[] };
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = picked.filePaths[0];
    return picked.canceled || !path ? null : previewSkill(path);
  });
  ipcMain.handle(IPC.customizePreviewSkill, (_event, path: unknown) => previewSkill(asString(path)));
  ipcMain.handle(IPC.customizeInstallSkill, (_event, id: unknown, source: unknown, scope: unknown) =>
    installSkill(workspacePath(id), asString(source), scope === "user" ? "user" : "project"),
  );
  ipcMain.handle(IPC.customizeTrashSkill, async (_event, id: unknown, dir: unknown) => {
    await shell.trashItem(await skillFolderToRemove(workspacePath(id), asString(dir)));
  });
  ipcMain.handle(IPC.customizeMcpJson, (_event, id: unknown, name: unknown, entry: unknown) =>
    setMcpJsonServer(
      workspacePath(id),
      asString(name),
      entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null,
    ),
  );
}
