import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import type { EditorInfo } from "../../shared/contract";

/** Editors the app looks for: the macOS app bundle, and the command they put on PATH elsewhere. */
const KNOWN: { id: string; name: string; app: string; cli: string }[] = [
  { id: "vscode", name: "Visual Studio Code", app: "Visual Studio Code.app", cli: "code" },
  { id: "cursor", name: "Cursor", app: "Cursor.app", cli: "cursor" },
  { id: "windsurf", name: "Windsurf", app: "Windsurf.app", cli: "windsurf" },
  { id: "zed", name: "Zed", app: "Zed.app", cli: "zed" },
  { id: "vscode-insiders", name: "VS Code Insiders", app: "Visual Studio Code - Insiders.app", cli: "code-insiders" },
  { id: "sublime", name: "Sublime Text", app: "Sublime Text.app", cli: "subl" },
  { id: "webstorm", name: "WebStorm", app: "WebStorm.app", cli: "webstorm" },
  { id: "idea", name: "IntelliJ IDEA", app: "IntelliJ IDEA.app", cli: "idea" },
];

export interface EditorProbe {
  platform: NodeJS.Platform;
  exists(path: string): boolean;
  /** PATH entries to look in for an editor's command. */
  path: string[];
  home: string;
}

const defaultProbe = (): EditorProbe => ({
  platform: process.platform,
  exists: existsSync,
  path: (process.env.PATH ?? "").split(delimiter).filter(Boolean),
  home: homedir(),
});

const commandIn = (probe: EditorProbe, cli: string): string | undefined => {
  const names = probe.platform === "win32" ? [`${cli}.cmd`, `${cli}.exe`] : [cli];
  for (const dir of probe.path) for (const name of names) if (probe.exists(join(dir, name))) return join(dir, name);
  return undefined;
};

/** Installed editors, in the order of `KNOWN`; `path` is the app bundle on macOS and the command elsewhere. */
export function findEditors(probe: EditorProbe = defaultProbe()): EditorInfo[] {
  const found: EditorInfo[] = [];
  for (const editor of KNOWN) {
    const path =
      probe.platform === "darwin"
        ? [join("/Applications", editor.app), join(probe.home, "Applications", editor.app)].find((p) => probe.exists(p))
        : commandIn(probe, editor.cli);
    if (path) found.push({ id: editor.id, name: editor.name, path });
  }
  return found;
}

/** A path the user picked as their editor, shown by its file name. */
export function customEditor(path: string): EditorInfo {
  return { id: path, name: basename(path).replace(/\.(app|exe|cmd)$/i, ""), path };
}

/**
 * The editor the `editor` preference names: a known id, an absolute path the
 * user picked, or "" for the first one installed. Null when there is none.
 */
export function resolveEditor(preference: string, installed: EditorInfo[], exists: (path: string) => boolean = existsSync): EditorInfo | null {
  if (preference) {
    const known = installed.find((e) => e.id === preference);
    if (known) return known;
    if (/^([a-zA-Z]:)?[\\/]/.test(preference) && exists(preference)) return customEditor(preference);
  }
  return installed[0] ?? null;
}

/** How to open `folder` with `editor`: macOS apps through `open -a`, anything else as a command taking the folder. */
export function editorCommand(
  editor: EditorInfo,
  folder: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; shell: boolean } {
  if (platform === "darwin" && /\.app\/?$/i.test(editor.path)) return { command: "open", args: ["-a", editor.path, folder], shell: false };
  // Windows runs .cmd launchers through the shell, which needs the paths quoted.
  if (platform === "win32" && /\.(cmd|bat)$/i.test(editor.path)) return { command: `"${editor.path}"`, args: [`"${folder}"`], shell: true };
  return { command: editor.path, args: [folder], shell: false };
}

export function openInEditor(editor: EditorInfo, folder: string): Promise<void> {
  const { command, args, shell } = editorCommand(editor, folder);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", shell, windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
