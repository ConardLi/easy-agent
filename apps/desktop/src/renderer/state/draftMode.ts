import type { ConfigSnapshot } from "../../shared/agent";
import type { StandardMode } from "../agent/viewModel";
import { useCustomize } from "./customize";
import { useSessions } from "./sessions";
import { useSettings } from "./settings";
import { useWorkspaces } from "./workspaces";

// A preview only. Without an explicit selection session/create resolves the Agent's own defaults.
function resolveMode(selected?: StandardMode, config?: ConfigSnapshot | null): StandardMode {
  const mode = config?.effective.mode;
  if (selected && mode?.source !== "policy") return selected;
  if (mode?.value === "auto" || mode?.value === "plan") return mode.value;
  if (mode?.source === "default" && config?.effective.autoMode?.value === true) return "auto";
  return "default";
}

export function useDraftMode(): StandardMode {
  const id = useWorkspaces((s) => s.activeId);
  const selected = useSessions((s) => s.draft.mode);
  const settings = useSettings((s) => (s.workspaceId === id ? s.config : null));
  const cached = useCustomize((s) => (id ? s.configs[id] : undefined));
  return resolveMode(selected, settings ?? cached);
}

export function draftMode(): StandardMode {
  const id = useWorkspaces.getState().activeId;
  const settings = useSettings.getState();
  return resolveMode(
    useSessions.getState().draft.mode,
    (settings.workspaceId === id ? settings.config : null) ?? (id ? useCustomize.getState().configs[id] : undefined),
  );
}
