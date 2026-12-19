import { AnimatePresence, motion } from "motion/react";
import { Tooltip } from "radix-ui";
import { useEffect, useLayoutEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import type { MenuCommand, Theme } from "../shared/contract";
import { AgentsView } from "./features/agents/AgentsView";
import { Composer } from "./features/composer/Composer";
import { CustomizeView } from "./features/customize/CustomizeView";
import { RightPanel } from "./features/panels/RightPanel";
import { ComparisonDialog } from "./features/requests/ComparisonDialog";
import { SettingsView } from "./features/settings/SettingsView";
import { Conversation } from "./features/session/Conversation";
import { RewindDialog } from "./features/session/RewindDialog";
import { ResumeModelDialog } from "./features/session/ResumeModelDialog";
import { CommandPalette } from "./features/shell/CommandPalette";
import { Toasts } from "./features/shell/Toasts";
import { TopBar } from "./features/shell/TopBar";
import { UpdateNotice } from "./features/shell/UpdateNotice";
import { CloneDialog } from "./features/workspace/CloneDialog";
import { FirstRun } from "./features/workspace/FirstRun";
import { AgentNotice } from "./features/composer/AgentNotice";
import { HostBanner } from "./features/workspace/HostBanner";
import { Sidebar } from "./features/workspace/Sidebar";
import { useSessionList } from "./features/workspace/sessionList";
import { Welcome } from "./features/workspace/Welcome";
import { desktop } from "./lib/desktop";
import { runAppCommand } from "./state/commands";
import { useAgents } from "./state/agents";
import { useCustomize } from "./state/customize";
import { usePrefs } from "./state/prefs";
import { useActiveView, useSessions } from "./state/sessions";
import { useSettings } from "./state/settings";
import { useUi } from "./state/ui";
import { useActiveWorkspace } from "./state/workspaces";

/** Put the theme on the document root; "system" follows the OS color scheme. */
export function applyTheme(theme: Theme, animate = false): void {
  const root = document.documentElement;
  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  if (animate && root.classList.contains(dark ? "light" : "dark")) {
    root.classList.add("theme-transition");
    setTimeout(() => root.classList.remove("theme-transition"), 260);
  }
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", !dark);
}

function useAppearance() {
  const { theme, accent, fontSize } = usePrefs(useShallow((s) => ({ theme: s.theme, accent: s.accent, fontSize: s.fontSize })));
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.accent = accent;
    root.dataset.size = String(fontSize);
    applyTheme(theme, true);
    const media = matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme(theme, true);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [theme, accent, fontSize]);
}

function Main() {
  const workspace = useActiveWorkspace();
  const view = useActiveView();
  const items = useSessionList(workspace?.id);
  const agentOf = useSessions((s) => (view ? s.agentOf[view.id] : undefined));
  if (!workspace) return <FirstRun />;
  if (!view) return <Welcome workspace={workspace} />;
  return (
    <>
      <Conversation view={view} workspaceName={workspace.name} startedAt={items.find((i) => i.id === view.id)?.startedAt} />
      <div className="mx-auto w-full max-w-[796px] px-8 empty:hidden">
        <AgentNotice sessionId={view.id} />
        <HostBanner workspace={workspace} agent={agentOf} model={view.model} className="mb-3" />
      </div>
      <Composer />
    </>
  );
}

/** Shortcuts the page handles itself, so they work with focus in a text box; the menu shows them too. */
const PAGE_KEYS: Record<string, MenuCommand> = { k: "command-palette", ".": "cycle-mode", j: "toggle-details" };

/**
 * The menu items carry the accelerators so they show in the menu bar. The page
 * handles the same keys first and stops them, so the menu does not run them
 * again; if a platform delivers one press both ways, the copy that follows at once is dropped.
 */
function useShortcuts() {
  useEffect(() => {
    // The menu shows these keys without registering them, so each press arrives here once.
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.isComposing) return;
      const id = PAGE_KEYS[e.key.toLowerCase()];
      if (!id) return;
      e.preventDefault();
      runAppCommand(id);
    };
    window.addEventListener("keydown", onKey);
    const off = desktop.menu.onCommand(runAppCommand);
    return () => {
      window.removeEventListener("keydown", onKey);
      off();
    };
  }, []);
}

export function App() {
  useAppearance();
  useShortcuts();
  const sidebarOpen = usePrefs((s) => s.sidebarOpen);
  const rightPanel = useUi((s) => s.rightPanel);
  const hasSession = !!useActiveView();
  const settingsOpen = useSettings((s) => s.open);
  const customizeOpen = useCustomize((s) => s.open);
  const hasWorkspace = !!useActiveWorkspace();
  const agentsOpen = useAgents((s) => s.open) && hasWorkspace;
  const fullPage = settingsOpen || customizeOpen || agentsOpen;

  return (
    <Tooltip.Provider delayDuration={350} skipDelayDuration={200}>
      <div className="flex h-full bg-bg text-fg">
        <AnimatePresence initial={false}>
          {sidebarOpen && (
            <motion.div
              key="sidebar"
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 272, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
              className="h-full shrink-0 overflow-hidden"
            >
              <Sidebar />
            </motion.div>
          )}
        </AnimatePresence>

        <main className={sidebarOpen ? "min-w-0 flex-1 py-2 pr-2" : "min-w-0 flex-1 p-2"}>
          <div className="flex h-full overflow-hidden rounded-[14px] bg-canvas shadow-canvas">
            {settingsOpen ? (
              <SettingsView />
            ) : customizeOpen ? (
              <CustomizeView />
            ) : agentsOpen ? (
              <AgentsView />
            ) : (
              <section className="flex min-w-0 flex-1 flex-col">
                <TopBar />
                <Main />
              </section>
            )}
            <AnimatePresence initial={false}>
              {rightPanel && hasSession && !fullPage && (
                <motion.div
                  key="right"
                  initial={{ width: 0, opacity: 0 }}
                  animate={{ width: 360, opacity: 1 }}
                  exit={{ width: 0, opacity: 0 }}
                  transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
                  className="h-full shrink-0 overflow-hidden"
                >
                  <RightPanel />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </main>
      </div>
      <Toasts />
      <UpdateNotice />
      <RewindDialog />
      <ResumeModelDialog />
      <ComparisonDialog />
      <CommandPalette />
      <CloneDialog />
    </Tooltip.Provider>
  );
}
