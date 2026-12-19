/**
 * The platform the window runs on, as the preload script reports it
 * (`process.platform`), and how shortcuts are written there. Falls back to
 * the browser's platform string where there is no preload (unit tests).
 */

function guess(): string {
  const name = typeof navigator !== "undefined" ? navigator.platform : "";
  if (name.startsWith("Mac")) return "darwin";
  if (name.startsWith("Win")) return "win32";
  return "linux";
}

const reported = typeof window !== "undefined" ? (window as { easyAgent?: { platform?: string } }).easyAgent?.platform : undefined;

export const platform: string = reported ?? guess();
export const isMac = platform === "darwin";

/** The modifier of app shortcuts: Command on macOS, Control elsewhere. */
export const MOD = isMac ? "⌘" : "Ctrl";
export const SHIFT = isMac ? "⇧" : "Shift";

/** A key combination as the platform writes it: `⌘N` on macOS, `Ctrl+N` elsewhere. */
export function shortcut(...keys: string[]): string {
  return keys.join(isMac ? "" : "+");
}
