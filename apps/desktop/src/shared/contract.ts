/**
 * IPC between the main process and the renderer. The preload script exposes
 * `DesktopApi` as `window.easyAgent`; channel names live here so both sides
 * agree on them.
 */

import type {
  AgentEventMessage,
  AgentLogMessage,
  AgentSessionUpdatedMessage,
  AgentMethod,
  AgentTraceMessage,
  CallOutcome,
  HostStatus,
  OpenSessionInfo,
  ParamsOf,
  ResultOf,
  SessionState,
} from "./agent";
import type { Language, Locale } from "./i18n";
import type { WorkspaceMedia } from "./workspaceMedia";

export const THEMES = ["system", "dark", "light"] as const;
export type Theme = (typeof THEMES)[number];

/** Names are in `accentLabel` (labels.ts), which follows the interface language. */
export const ACCENTS = [
  { id: "iris", color: "#7c83ff" },
  { id: "ember", color: "#f97a45" },
  { id: "jade", color: "#22c38a" },
  { id: "sky", color: "#3aa3f0" },
  { id: "rose", color: "#f0588a" },
  { id: "graphite", color: "#71717a" },
] as const;
export type AccentId = (typeof ACCENTS)[number]["id"];

export const FONT_SIZES = [14, 15, 16] as const;
export type FontSize = (typeof FONT_SIZES)[number];

/** Desktop app preferences, stored in the app data directory, never in Easy Agent settings files. */
export interface Prefs {
  /** Interface language; "system" follows the system's preferred languages. */
  language: Language;
  theme: Theme;
  accent: AccentId;
  fontSize: FontSize;
  sidebarOpen: boolean;
  /** The key that sends a message; the other combination inserts a newline. */
  sendWith: "enter" | "mod-enter";
  /** Notify when a session finishes a turn or waits for an answer while the window is in the background. */
  notifyOnFinish: boolean;
  reopenLastWorkspace: boolean;
  /** Keep thinking expanded while it streams. */
  showThinking: boolean;
  /** Run the bundled Agent, or an `eagent` installed on the system. */
  agentRuntime: "bundled" | "system";
  agentPath: string;
  /** Passed as `--settings`; layered above user, project, and local settings. */
  extraSettingsFile: string;
  autoRestart: boolean;
  debugLogging: boolean;
  /** Check for new versions of the app in the background (packaged builds only). */
  checkForUpdates: boolean;
  /** Editor for「在编辑器中打开」: a known editor's id, a path the user picked, or "" for the first one installed. */
  editor: string;
}

export const DEFAULT_PREFS: Prefs = {
  language: "system",
  theme: "system",
  accent: "iris",
  fontSize: 15,
  sidebarOpen: true,
  sendWith: "enter",
  notifyOnFinish: true,
  reopenLastWorkspace: true,
  showThinking: true,
  agentRuntime: "bundled",
  agentPath: "eagent",
  extraSettingsFile: "",
  autoRestart: true,
  debugLogging: false,
  checkForUpdates: true,
  editor: "",
};

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  versions: { electron: string; chrome: string; node: string };
  /** Login name of the OS user, shown in the sidebar footer. */
  userName: string;
  /** The interface language the system asks for; the `language` preference "system" resolves to it. */
  systemLocale: Locale;
  /** Home directory, so paths under it can be shown as `~/…`. */
  home: string;
}

/** An editor installed on this machine, or one the user picked. */
export interface EditorInfo {
  id: string;
  name: string;
  /** App bundle on macOS, the command elsewhere. */
  path: string;
}

/** Progress of a running `git clone`, one line of git's output at a time. */
export interface CloneProgress {
  line: string;
}

/**
 * Where the app stands with its own updates. `unsupported`: development and
 * unpackaged runs, which never check; `latest`: the last check found nothing
 * newer; `ready`: a new version is downloaded and installs on restart.
 */
export type UpdateStatus =
  | { state: "unsupported"; reason: string }
  | { state: "idle" }
  | { state: "checking" }
  | { state: "latest"; checkedAt: number }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | { state: "error"; message: string };

/** Application menu items the renderer acts on. */
export type MenuCommand =
  | "toggle-sidebar"
  | "toggle-details"
  | "new-session"
  | "open-folder"
  | "clone-repository"
  | "open-in-editor"
  | "open-settings"
  | "open-customize"
  | "command-palette"
  | "cycle-mode";

/** A folder the user opened; it gets its own Agent processes. */
export interface WorkspaceInfo {
  id: string;
  path: string;
  name: string;
  color: string;
  addedAt: number;
  openedAt: number;
  /** Session to reopen next time the workspace is shown. */
  lastSessionId?: string | null;
  pinnedSessions: string[];
}

export interface WorkspacesState {
  workspaces: WorkspaceInfo[];
  activeId: string | null;
}

/** Environment variable a keychain key is passed to the Agent as; settings files refer to it as `${…}`. */
export const secretEnvName = (name: string) => `EASY_AGENT_KEY_${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

/** An image the main process produced, e.g. a screen capture. */
export interface CapturedImage {
  data: string;
  mimeType: "image/png";
}

export type WorkspacePatch = Partial<Pick<WorkspaceInfo, "lastSessionId" | "pinnedSessions">>;

export const IPC = {
  appInfo: "app:info",
  prefsGet: "prefs:get",
  prefsUpdate: "prefs:update",
  prefsChanged: "prefs:changed",
  menuCommand: "menu:command",
  workspacesGet: "workspaces:get",
  workspacesOpenFolder: "workspaces:open-folder",
  workspacesActivate: "workspaces:activate",
  workspacesRemove: "workspaces:remove",
  workspacesUpdate: "workspaces:update",
  workspacesBranch: "workspaces:branch",
  workspacesFiles: "workspaces:files",
  workspacesMedia: "workspaces:media",
  appCaptureScreen: "app:capture-screen",
  appSaveText: "app:save-text",
  appOpenPath: "app:open-path",
  appOpenExternal: "app:open-external",
  appEditors: "app:editors",
  appPickEditor: "app:pick-editor",
  appOpenInEditor: "app:open-in-editor",
  workspacesPickParent: "workspaces:pick-parent",
  workspacesClone: "workspaces:clone",
  workspacesCloneCancel: "workspaces:clone-cancel",
  workspacesCloneProgress: "workspaces:clone-progress",
  secretsList: "secrets:list",
  secretsSet: "secrets:set",
  workspacesChanged: "workspaces:changed",
  agentStart: "agent:start",
  agentRestart: "agent:restart",
  agentCall: "agent:call",
  agentSnapshot: "agent:snapshot",
  agentOpenSessions: "agent:open-sessions",
  agentRestartAgents: "agent:restart-agents",
  agentPickImport: "agent:pick-import",
  agentStatus: "agent:status",
  agentEvent: "agent:event",
  agentTraceEvent: "agent:trace-event",
  agentLog: "agent:log",
  agentSessionUpdated: "agent:session-updated",
  appSetBadge: "app:set-badge",
  customizeRead: "customize:read",
  customizeWrite: "customize:write",
  customizeList: "customize:list",
  customizePickSkill: "customize:pick-skill",
  customizePreviewSkill: "customize:preview-skill",
  customizeInstallSkill: "customize:install-skill",
  customizeTrashSkill: "customize:trash-skill",
  customizeMcpJson: "customize:mcp-json",
  updatesStatus: "updates:status",
  updatesCheck: "updates:check",
  updatesInstall: "updates:install",
  updatesChanged: "updates:changed",
} as const;

/** A skill folder read before it is installed. */
export interface SkillPreview {
  source: string;
  name: string;
  description: string;
  files: string[];
}

export interface DesktopApi {
  platform: string;
  app: {
    info(): Promise<AppInfo>;
    /** Let the user select a screen region; null when cancelled or unsupported on this platform. */
    captureScreen(): Promise<CapturedImage | null>;
    /** Save text through the system save dialog; returns the path, or null when cancelled. */
    saveText(defaultName: string, text: string): Promise<string | null>;
    /** Show a folder in the file manager; `~` is the home directory. */
    openPath(path: string): Promise<void>;
    /** Open an https link in the default browser. */
    openExternal(url: string): Promise<void>;
    /** Editors installed on this machine, and the one the `editor` preference resolves to (null when there is none). */
    editors(): Promise<{ installed: EditorInfo[]; current: EditorInfo | null }>;
    /** Choose an editor application with the system dialog; null when cancelled. */
    pickEditor(): Promise<EditorInfo | null>;
    /** Open a workspace in the preferred editor; false when no editor is installed or picked. */
    openInEditor(workspaceId: string): Promise<boolean>;
    /** Show how many sessions wait for the user on the Dock or taskbar icon; 0 clears it. */
    setBadge(count: number): Promise<void>;
  };
  /**
   * API keys in the Agent's credential store (the system keychain), shared
   * with `eagent credentials`. A profile refers to one as `${NAME}`.
   */
  secrets: {
    /** Saved keys by variable name, with masked values. */
    list(): Promise<Record<string, string>>;
    /** Save a key under a variable name, or delete it with null. Agent processes see the change after they restart. */
    set(name: string, value: string | null): Promise<void>;
  };
  /** Absolute path of a file dropped or pasted into the page, or "" when it has none. */
  pathOf(file: File): string;
  prefs: {
    get(): Promise<Prefs>;
    update(patch: Partial<Prefs>): Promise<Prefs>;
    /** Changes made outside the renderer, e.g. from the application menu. */
    onChange(listener: (prefs: Prefs) => void): () => void;
  };
  menu: { onCommand(listener: (command: MenuCommand) => void): () => void };
  /** The app's own updates, from GitHub releases. */
  updates: {
    status(): Promise<UpdateStatus>;
    /** Check now, whatever the preference; resolves once the feed has been read. */
    check(): Promise<UpdateStatus>;
    /** Restart into a downloaded update; false when none is ready. */
    install(): Promise<boolean>;
    onChange(listener: (status: UpdateStatus) => void): () => void;
  };
  workspaces: {
    get(): Promise<WorkspacesState>;
    /** Pick a folder with the system dialog and add it; null when cancelled. */
    openFolder(): Promise<WorkspaceInfo | null>;
    /** Pick the folder a repository is cloned into; null when cancelled. */
    pickParent(): Promise<string | null>;
    /** Clone a repository into `parent` and add it as a workspace; rejects with git's output. */
    clone(url: string, parent: string): Promise<WorkspaceInfo>;
    /** Stop the running clone. */
    cancelClone(): Promise<void>;
    onCloneProgress(listener: (progress: CloneProgress) => void): () => void;
    activate(id: string): Promise<void>;
    remove(id: string): Promise<void>;
    update(id: string, patch: WorkspacePatch): Promise<void>;
    /** Current git branch, or null outside a repository. */
    branch(id: string): Promise<string | null>;
    /** Workspace files matching a query, relative to the workspace root. */
    files(id: string, query: string): Promise<string[]>;
    /** Bounded image or video in the active, trusted workspace. */
    media(id: string, source: string): Promise<WorkspaceMedia | null>;
    onChange(listener: (state: WorkspacesState) => void): () => void;
  };
  /**
   * A workspace's Agent processes: one for its default Agent, started with
   * `start`, and one for each other Agent a session was opened with
   * (`session/create` or `session/resume` with `agent`). Calls about an open
   * session go to the process that has it open; the others to the default
   * Agent's process.
   */
  agent: {
    /** Start the workspace's default-Agent process if needed and return its status. */
    start(workspaceId: string): Promise<HostStatus>;
    /** Restart every Agent process of the workspace; returns the default-Agent process's status. */
    restart(workspaceId: string, trust: "persisted" | "session"): Promise<HostStatus>;
    call<M extends AgentMethod>(workspaceId: string, method: M, params: ParamsOf<M>): Promise<CallOutcome<ResultOf<M>>>;
    snapshot(workspaceId: string, sessionId: string): Promise<CallOutcome<{ state: SessionState; seq: number }>>;
    openSessions(workspaceId: string): Promise<OpenSessionInfo[]>;
    /** Restart the workspace's processes that run one of `agents`, reopening their sessions; returns the Agents restarted. */
    restartAgents(workspaceId: string, agents: string[]): Promise<string[]>;
    /** Choose an exported Agent file with the system dialog and read it; null when cancelled. */
    pickImport(): Promise<{ file: string; data: unknown } | null>;
    /** `agent` is null for the default-Agent process, otherwise the Agent the process was started for. */
    onStatus(listener: (workspaceId: string, status: HostStatus, agent: string | null) => void): () => void;
    onEvent(listener: (message: AgentEventMessage) => void): () => void;
    /** Requests and decisions as they are recorded, for the timeline; never part of the conversation. */
    onTraceEvent(listener: (message: AgentTraceMessage) => void): () => void;
    onLog(listener: (message: AgentLogMessage) => void): () => void;
    /** A saved session was renamed, archived, brought back, or titled after its first turn. */
    onSessionUpdated(listener: (message: AgentSessionUpdatedMessage) => void): () => void;
  };
  /**
   * Files behind the customize pages. Paths must be inside the workspace or
   * `~/.easy-agent`, or be an AGENTS.md / AGENT.md in a parent folder; only
   * Markdown files can be written.
   */
  customize: {
    readText(workspaceId: string, path: string): Promise<string>;
    writeText(workspaceId: string, path: string, content: string): Promise<void>;
    /** Files in a folder, relative to it. */
    listFiles(workspaceId: string, dir: string): Promise<string[]>;
    /** Choose a skill folder with the system dialog; null when cancelled. */
    pickSkill(): Promise<SkillPreview | null>;
    /** Read a dropped skill folder or SKILL.md. */
    previewSkill(path: string): Promise<SkillPreview>;
    /** Copy a skill into the user or project skills folder; returns the new folder. */
    installSkill(workspaceId: string, source: string, scope: "user" | "project"): Promise<string>;
    /** Move a skill folder from the user or project skills folder to the trash. */
    trashSkill(workspaceId: string, dir: string): Promise<void>;
    /** Add, replace, or (with null) remove one server in the project's `.mcp.json`. */
    setMcpJsonServer(workspaceId: string, name: string, entry: Record<string, unknown> | null): Promise<void>;
  };
}
