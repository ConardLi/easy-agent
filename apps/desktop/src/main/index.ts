import { join } from "node:path";
import { app, BrowserWindow, Menu, nativeTheme, safeStorage, session } from "electron";
import { IPC, type MenuCommand } from "../shared/contract";
import { t } from "../shared/i18n";
import { HostManager } from "./agent/hosts";
import { bundledAgentCli } from "./agent/runtime";
import { registerIpc } from "./ipc";
import { applyLanguage } from "./locale";
import { buildMenu } from "./menu";
import { createPrefsStore } from "./services/prefs";
import { createSecretStore } from "./services/secrets";
import { fromAppUpdater, UpdateService } from "./services/updates";
import { createWorkspaceStore } from "./services/workspaces";
import { applyWindowTheme, createMainWindow } from "./window";

// Tests point the app at a throwaway data directory.
const userDataDir = process.env.EASY_AGENT_DESKTOP_USER_DATA;
if (userDataDir) app.setPath("userData", userDataDir);

app.setName("Easy Agent");

/** Deny every web permission except clipboard writes (copy buttons) and notifications (finished sessions). */
function lockDownSession(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(permission === "clipboard-sanitized-write" || permission === "notifications"),
  );
  app.on("web-contents-created", (_event, contents) => contents.on("will-attach-webview", (e) => e.preventDefault()));
}

/**
 * Updates come from the GitHub releases named in the packaged app's
 * app-update.yml. Development and unpackaged runs have no such file and
 * never check.
 */
async function createUpdateService(automatic: () => boolean): Promise<UpdateService> {
  const onStatus = (status: UpdateService["status"]) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.updatesChanged, status);
  };
  if (!app.isPackaged) return new UpdateService({ updater: null, unsupportedReason: () => t("开发版本不检查更新"), automatic, onStatus });
  const { default: electronUpdater } = await import("electron-updater");
  return new UpdateService({ updater: fromAppUpdater(electronUpdater.autoUpdater), unsupportedReason: "", automatic, onStatus });
}

function focusOrOpen(): BrowserWindow {
  const win = BrowserWindow.getAllWindows()[0] ?? createMainWindow();
  if (win.isMinimized()) win.restore();
  win.focus();
  return win;
}

async function start(): Promise<void> {
  await app.whenReady();
  const prefs = createPrefsStore(join(app.getPath("userData"), "preferences.json"));
  let locale = applyLanguage(prefs.get().language);
  const workspaces = createWorkspaceStore(join(app.getPath("userData"), "workspaces.json"));
  const secrets = createSecretStore(
    join(app.getPath("userData"), "secrets.json"),
    () => bundledAgentCli(app.isPackaged ? process.resourcesPath : undefined),
    (value) => {
      try {
        return safeStorage.decryptString(Buffer.from(value, "base64"));
      } catch {
        return null;
      }
    },
  );
  // Keys an older version kept in its own file move to the credential store; until then they still reach the Agent.
  void secrets.migrate();
  const hosts = new HostManager(workspaces, prefs, secrets);
  nativeTheme.themeSource = prefs.get().theme;
  lockDownSession();
  const updates = await createUpdateService(() => prefs.get().checkForUpdates);
  registerIpc({ prefs, workspaces, hosts, secrets, updates });
  updates.schedule();
  workspaces.onChange((state) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.workspacesChanged, state);
  });

  // Let every Agent process end its turns and save its sessions before the app exits.
  let quitting = false;
  app.on("will-quit", (event) => {
    if (quitting || !hosts.running) return;
    event.preventDefault();
    quitting = true;
    // Electron ignores app.quit() while will-quit is still being handled, and with no process
    // left to stop (an Agent that never started) stopAll() settles before the handler returns.
    void hosts.stopAll().finally(() => setImmediate(() => app.quit()));
  });

  const send = (command: MenuCommand) => (BrowserWindow.getFocusedWindow() ?? focusOrOpen()).webContents.send(IPC.menuCommand, command);
  const refreshMenu = () => Menu.setApplicationMenu(buildMenu({ prefs: prefs.get(), send, updatePrefs: (patch) => void prefs.update(patch) }));
  refreshMenu();

  prefs.onChange((next) => {
    const previousLocale = locale;
    locale = applyLanguage(next.language);
    nativeTheme.themeSource = next.theme;
    updates.schedule();
    refreshMenu();
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC.prefsChanged, next);
      // The update status can carry text from the main process.
      if (locale !== previousLocale) win.webContents.send(IPC.updatesChanged, updates.status);
    }
  });
  nativeTheme.on("updated", () => {
    for (const win of BrowserWindow.getAllWindows()) applyWindowTheme(win);
  });

  createMainWindow();
  app.on("activate", () => focusOrOpen());
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => focusOrOpen());
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  void start();
}
