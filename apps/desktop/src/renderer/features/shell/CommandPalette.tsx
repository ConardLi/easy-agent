import {
  ArrowUpRight,
  Bot,
  Check,
  Cpu,
  FolderGit2,
  FolderOpen,
  type LucideIcon,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  SquareArrowOutUpRight,
  SquarePen,
  TerminalSquare,
} from "lucide-react";
import { Dialog } from "radix-ui";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { MenuCommand } from "../../../shared/contract";
import { t } from "../../../shared/i18n";
import { BrandIcon } from "../../design/BrandIcon";
import { cn, Shortcut } from "../../design/primitives";
import { useSessionModels } from "../../lib/modelIndex";
import { modes } from "../../lib/modes";
import { uiActions } from "../../lib/slash";
import { openSession, runUiAction, setMode, setModel, switchWorkspace } from "../../state/actions";
import { appCommands, runAppCommand } from "../../state/commands";
import { useDraftMode } from "../../state/draftMode";
import { useActiveView, useSessions } from "../../state/sessions";
import { useSettings } from "../../state/settings";
import { useUi } from "../../state/ui";
import { defaultAgentOf, useActiveWorkspace, useRuntime, useWorkspaces } from "../../state/workspaces";
import { settingsNav } from "../settings/SettingsView";
import { WorkspaceAvatar } from "../workspace/WorkspaceAvatar";
import { useSessionList } from "../workspace/sessionList";

interface Item {
  id: string;
  group: string;
  label: string;
  /** Shown after the label and searched too. */
  hint?: string;
  /** Searched, never shown: old command names, ids. */
  keywords?: string;
  keys?: string[];
  icon?: LucideIcon;
  leading?: React.ReactNode;
  current?: boolean;
  run(): void;
}

const COMMAND_ICON: Partial<Record<MenuCommand, LucideIcon>> = {
  "new-session": SquarePen,
  "open-folder": FolderOpen,
  "clone-repository": FolderGit2,
  "open-in-editor": SquareArrowOutUpRight,
  "open-customize": Sparkles,
  "open-settings": Settings2,
  "toggle-sidebar": PanelLeft,
  "toggle-details": PanelRight,
  "cycle-mode": ShieldCheck,
};

/** What the composer's `/` already offers as commands, the modes, or the menu: listed once, under those. */
const COVERED = new Set(["plan", "auto", "new", "settings", "rewind", "resume"]);

/** Empty query: a few of each long group, so the list stays a glance. */
const PREVIEW = 6;

function score(item: Item, query: string): number {
  if (!query) return 1;
  const label = item.label.toLowerCase();
  if (label.startsWith(query)) return 3;
  if (label.includes(query)) return 2;
  return `${item.hint ?? ""} ${item.keywords ?? ""}`.toLowerCase().includes(query) ? 1 : 0;
}

function useItems(): Item[] {
  const workspace = useActiveWorkspace();
  const runtime = useRuntime(workspace?.id);
  const view = useActiveView();
  const sessions = useSessionList(workspace?.id);
  const workspaces = useWorkspaces((s) => s.workspaces);
  const { models, defaultModel } = useSessionModels();
  const draft = useSessions((s) => s.draft);
  const modeForDraft = useDraftMode();
  const mode = view ? view.permissionMode : modeForDraft;
  const model = view ? view.model : (draft.model ?? defaultModel);

  return useMemo(() => {
    const items: Item[] = [];
    const sessionGroup = t("会话");
    for (const session of sessions.filter((s) => !s.archived).sort((a, b) => b.updatedAt - a.updatedAt)) {
      items.push({
        id: `session:${session.id}`,
        group: sessionGroup,
        label: session.title,
        icon: MessageSquare,
        current: session.id === view?.id,
        run: () => workspace && void openSession(workspace.id, session.id),
      });
    }
    const commandGroup = t("命令");
    for (const command of appCommands()) {
      if (command.available && !command.available()) continue;
      items.push({
        id: `command:${command.id}`,
        group: commandGroup,
        label: command.label.replace(/…$/, ""),
        keywords: command.id,
        keys: command.keys,
        icon: COMMAND_ICON[command.id] ?? TerminalSquare,
        run: () => runAppCommand(command.id),
      });
    }
    for (const action of uiActions()) {
      if (!action.action || COVERED.has(action.action)) continue;
      const id = action.action;
      items.push({
        id: `action:${id}`,
        group: commandGroup,
        label: action.name,
        hint: action.description,
        keywords: action.aliases?.map((a) => `/${a}`).join(" "),
        icon: ArrowUpRight,
        run: () => {
          if (id === "model" || id === "effort") useUi.getState().setPicker(id);
          else runUiAction(id);
        },
      });
    }
    const modeGroup = t("权限模式");
    for (const m of modes()) {
      items.push({
        id: `mode:${m.id}`,
        group: modeGroup,
        label: m.label,
        hint: m.hint,
        keywords: m.id,
        icon: ShieldCheck,
        current: m.id === mode,
        run: () => void setMode(m.id),
      });
    }
    const modelGroup = t("模型");
    for (const m of models) {
      items.push({
        id: `model:${m.id}`,
        group: modelGroup,
        label: m.label,
        hint: m.detail ? `${m.detail} · ${m.provider}` : m.provider,
        keywords: `${m.id} ${m.model}`,
        leading: <BrandIcon id={m.icon} size={14} />,
        current: m.id === model,
        run: () => void setModel(m.id),
      });
    }
    // The Agent is picked when a session starts; an open session keeps its own.
    if (!view && (runtime.agents?.length ?? 0) > 1) {
      const fallback = defaultAgentOf(runtime);
      for (const agent of runtime.agents ?? []) {
        items.push({
          id: `agent:${agent.name}`,
          group: "Agent",
          label: agent.name,
          hint: agent.description,
          icon: Bot,
          current: (draft.agent ?? fallback) === agent.name,
          run: () => useSessions.getState().setDraft({ agent: agent.name === fallback ? undefined : agent.name }),
        });
      }
    }
    const workspaceGroup = t("工作区");
    for (const w of workspaces) {
      if (w.id === workspace?.id) continue;
      items.push({
        id: `workspace:${w.id}`,
        group: workspaceGroup,
        label: w.name,
        hint: w.path,
        leading: <WorkspaceAvatar name={w.name} color={w.color} size={16} />,
        run: () => void switchWorkspace(w.id),
      });
    }
    const settingsGroup = t("设置");
    for (const group of settingsNav()) {
      for (const section of group.items) {
        items.push({
          id: `settings:${section.id}`,
          group: settingsGroup,
          label: section.label,
          hint: group.group,
          keywords: section.id,
          icon: section.icon ?? Cpu,
          run: () => useSettings.getState().openSettings(section.id),
        });
      }
    }
    return items;
  }, [sessions, view, workspace, runtime, workspaces, models, draft.agent, mode, model]);
}

/** ⌘K: one list for sessions, window commands, modes, models, Agents, workspaces, and settings pages. */
export function CommandPalette() {
  const open = useUi((s) => s.palette);
  const setPalette = useUi((s) => s.setPalette);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const all = useItems();

  const q = query.trim().toLowerCase();
  const shown = useMemo(() => {
    const matched = all.map((item) => ({ item, score: score(item, q) })).filter((m) => m.score > 0);
    const groups = new Map<string, Item[]>();
    for (const { item } of q ? matched.sort((a, b) => b.score - a.score) : matched) {
      const group = groups.get(item.group) ?? [];
      // Settings and commands are short; sessions, models, and workspaces can be long.
      if (!q && group.length >= PREVIEW && item.group !== t("命令") && item.group !== t("设置")) continue;
      group.push(item);
      groups.set(item.group, group);
    }
    return [...groups.entries()];
  }, [all, q]);
  const flat = useMemo(() => shown.flatMap(([, items]) => items), [shown]);

  useEffect(() => setCursor(0), [q, open]);
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const run = (item: Item | undefined) => {
    if (!item) return;
    setPalette(false);
    // Let the dialog hand focus back before the command moves it.
    requestAnimationFrame(() => item.run());
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (flat.length) setCursor((c) => (c + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(flat[cursor]);
    }
  };

  let index = -1;
  return (
    <Dialog.Root open={open} onOpenChange={setPalette}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay-in fixed inset-0 z-[90] bg-black/25" />
        <Dialog.Content
          aria-describedby={undefined}
          className="dialog-in fixed left-1/2 top-[12vh] z-[91] flex max-h-[min(560px,76vh)] w-[min(620px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-line bg-elevated shadow-pop outline-none"
        >
          <Dialog.Title className="sr-only">{t("命令面板")}</Dialog.Title>
          <div className="flex items-center gap-2.5 border-b border-line px-4">
            <Search className="size-4 shrink-0 text-fg-3" />
            <input
              role="combobox"
              aria-expanded
              aria-controls="palette-list"
              aria-activedescendant={flat[cursor] ? `palette-${flat[cursor]!.id}` : undefined}
              aria-label={t("搜索会话和命令")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t("搜索会话、命令、模型、设置…")}
              className="h-12 min-w-0 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-fg-4"
            />
          </div>
          <div ref={list} id="palette-list" role="listbox" aria-label={t("命令面板")} className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1.5">
            {flat.length === 0 && <p className="px-3 py-6 text-center text-[12.5px] text-fg-3">{t("没有匹配的会话或命令")}</p>}
            {shown.map(([group, items]) => (
              // biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox; a fieldset is for form controls
              <div key={group} role="group" aria-label={group} className="pb-1">
                <div className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-fg-4">{group}</div>
                {items.map((item) => {
                  index++;
                  const i = index;
                  const Icon = item.icon;
                  return (
                    // biome-ignore lint/a11y/useFocusableInteractive: focus stays in the search box, which tracks the active option
                    // biome-ignore lint/a11y/useKeyWithClickEvents: the search box handles the keys for the options
                    <div
                      key={item.id}
                      id={`palette-${item.id}`}
                      role="option"
                      aria-selected={i === cursor}
                      data-index={i}
                      onMouseMove={() => setCursor(i)}
                      onClick={() => run(item)}
                      className={cn(
                        "flex h-9 cursor-default select-none items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-fg-2",
                        i === cursor && "bg-surface-2 text-fg",
                      )}
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center text-fg-3 [&_svg]:size-[15px]">
                        {item.leading ?? (Icon && <Icon />)}
                      </span>
                      <span className="min-w-0 truncate">{item.label}</span>
                      {item.hint && <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-4">{item.hint}</span>}
                      {!item.hint && <span className="flex-1" />}
                      {item.current && <Check aria-label={t("当前")} className="size-3.5 shrink-0 text-accent" />}
                      {item.keys && <Shortcut keys={item.keys} className="shrink-0" />}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
