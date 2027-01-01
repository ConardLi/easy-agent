import { contextBridge, type IpcRendererEvent, ipcRenderer, webUtils } from "electron";
import type { AgentEventMessage, AgentLogMessage, AgentSessionUpdatedMessage, AgentTraceMessage, HostStatus } from "../shared/agent";
import { type CloneProgress, type DesktopApi, IPC, type MenuCommand, type Prefs, type UpdateStatus, type WorkspacesState } from "../shared/contract";

function subscribe<A extends unknown[]>(channel: string, listener: (...args: A) => void): () => void {
  const handler = (_event: IpcRendererEvent, ...args: unknown[]) => listener(...(args as A));
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
}

const api: DesktopApi = {
  platform: process.platform,
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
    captureScreen: () => ipcRenderer.invoke(IPC.appCaptureScreen),
    saveText: (defaultName, text) => ipcRenderer.invoke(IPC.appSaveText, defaultName, text),
    openPath: (path) => ipcRenderer.invoke(IPC.appOpenPath, path),
    openExternal: (url) => ipcRenderer.invoke(IPC.appOpenExternal, url),
    editors: () => ipcRenderer.invoke(IPC.appEditors),
    pickEditor: () => ipcRenderer.invoke(IPC.appPickEditor),
    openInEditor: (workspaceId) => ipcRenderer.invoke(IPC.appOpenInEditor, workspaceId),
    setBadge: (count) => ipcRenderer.invoke(IPC.appSetBadge, count),
  },
  secrets: {
    list: () => ipcRenderer.invoke(IPC.secretsList),
    set: (name, value) => ipcRenderer.invoke(IPC.secretsSet, name, value),
  },
  pathOf: (file) => webUtils.getPathForFile(file),
  prefs: {
    get: () => ipcRenderer.invoke(IPC.prefsGet),
    update: (patch) => ipcRenderer.invoke(IPC.prefsUpdate, patch),
    onChange: (listener) => subscribe<[Prefs]>(IPC.prefsChanged, listener),
  },
  menu: { onCommand: (listener) => subscribe<[MenuCommand]>(IPC.menuCommand, listener) },
  updates: {
    status: () => ipcRenderer.invoke(IPC.updatesStatus),
    check: () => ipcRenderer.invoke(IPC.updatesCheck),
    install: () => ipcRenderer.invoke(IPC.updatesInstall),
    onChange: (listener) => subscribe<[UpdateStatus]>(IPC.updatesChanged, listener),
  },
  workspaces: {
    get: () => ipcRenderer.invoke(IPC.workspacesGet),
    openFolder: () => ipcRenderer.invoke(IPC.workspacesOpenFolder),
    pickParent: () => ipcRenderer.invoke(IPC.workspacesPickParent),
    clone: (url, parent) => ipcRenderer.invoke(IPC.workspacesClone, url, parent),
    cancelClone: () => ipcRenderer.invoke(IPC.workspacesCloneCancel),
    onCloneProgress: (listener) => subscribe<[CloneProgress]>(IPC.workspacesCloneProgress, listener),
    activate: (id) => ipcRenderer.invoke(IPC.workspacesActivate, id),
    remove: (id) => ipcRenderer.invoke(IPC.workspacesRemove, id),
    update: (id, patch) => ipcRenderer.invoke(IPC.workspacesUpdate, id, patch),
    branch: (id) => ipcRenderer.invoke(IPC.workspacesBranch, id),
    files: (id, query) => ipcRenderer.invoke(IPC.workspacesFiles, id, query),
    media: (id, source) => ipcRenderer.invoke(IPC.workspacesMedia, id, source),
    onChange: (listener) => subscribe<[WorkspacesState]>(IPC.workspacesChanged, listener),
  },
  agent: {
    start: (workspaceId) => ipcRenderer.invoke(IPC.agentStart, workspaceId),
    restart: (workspaceId, trust) => ipcRenderer.invoke(IPC.agentRestart, workspaceId, trust),
    call: (workspaceId, method, params) => ipcRenderer.invoke(IPC.agentCall, workspaceId, method, params),
    snapshot: (workspaceId, sessionId) => ipcRenderer.invoke(IPC.agentSnapshot, workspaceId, sessionId),
    openSessions: (workspaceId) => ipcRenderer.invoke(IPC.agentOpenSessions, workspaceId),
    restartAgents: (workspaceId, agents) => ipcRenderer.invoke(IPC.agentRestartAgents, workspaceId, agents),
    pickImport: () => ipcRenderer.invoke(IPC.agentPickImport),
    onStatus: (listener) => subscribe<[string, HostStatus, string | null]>(IPC.agentStatus, listener),
    onEvent: (listener) => subscribe<[AgentEventMessage]>(IPC.agentEvent, listener),
    onTraceEvent: (listener) => subscribe<[AgentTraceMessage]>(IPC.agentTraceEvent, listener),
    onLog: (listener) => subscribe<[AgentLogMessage]>(IPC.agentLog, listener),
    onSessionUpdated: (listener) => subscribe<[AgentSessionUpdatedMessage]>(IPC.agentSessionUpdated, listener),
  },
  customize: {
    readText: (workspaceId, path) => ipcRenderer.invoke(IPC.customizeRead, workspaceId, path),
    writeText: (workspaceId, path, content) => ipcRenderer.invoke(IPC.customizeWrite, workspaceId, path, content),
    listFiles: (workspaceId, dir) => ipcRenderer.invoke(IPC.customizeList, workspaceId, dir),
    pickSkill: () => ipcRenderer.invoke(IPC.customizePickSkill),
    previewSkill: (path) => ipcRenderer.invoke(IPC.customizePreviewSkill, path),
    installSkill: (workspaceId, source, scope) => ipcRenderer.invoke(IPC.customizeInstallSkill, workspaceId, source, scope),
    trashSkill: (workspaceId, dir) => ipcRenderer.invoke(IPC.customizeTrashSkill, workspaceId, dir),
    setMcpJsonServer: (workspaceId, name, entry) => ipcRenderer.invoke(IPC.customizeMcpJson, workspaceId, name, entry),
  },
};

contextBridge.exposeInMainWorld("easyAgent", api);
