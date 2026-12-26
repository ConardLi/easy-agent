/**
 * The settings view: which page is open, which file Agent settings are
 * written to, and the active workspace's settings as the Agent reports them
 * (`config/read`). Every edit goes back through `config/write`, then the
 * snapshot is read again, so the pages always show what the files contain.
 */

import { create } from "zustand";
import type { ConfigSnapshot } from "../../shared/agent";
import { t } from "../../shared/i18n";
import { agent, describeError } from "../agent/client";
import { type AgentSettings, agentFromConfig, type SettingKey, type SettingSources, writesFor } from "../features/settings/agentSettings";
import { type providerPlan, providersFromConfig, reconcileProviders } from "../features/settings/providers";
import { desktop } from "../lib/desktop";
import type { ProviderConfig } from "../lib/models";
import { SCOPE_FILE, type WriteScope } from "../lib/scopes";
import { useUi } from "./ui";
import { useWorkspaces } from "./workspaces";

export type SettingsSection =
  | "general"
  | "appearance"
  | "shortcuts"
  | "runtime"
  | "about"
  | "models"
  | "behavior"
  | "permissions"
  | "sandbox"
  | "env"
  | "data"
  | "terminal";

export const AGENT_SECTIONS: SettingsSection[] = ["models", "behavior", "permissions", "sandbox", "env", "data", "terminal"];

interface SettingsStore {
  open: boolean;
  section: SettingsSection;
  writeScope: WriteScope;
  config: ConfigSnapshot | null;
  /** Workspace the snapshot was read from. */
  workspaceId: string | null;
  error: string | null;
  agent: AgentSettings | null;
  sources: SettingSources;
  providers: ProviderConfig[];
  secrets: Record<string, string>;
  openSettings(section?: SettingsSection): void;
  closeSettings(): void;
  setWriteScope(scope: WriteScope): void;
}

export const useSettings = create<SettingsStore>()((set) => ({
  open: false,
  section: "general",
  writeScope: "user",
  config: null,
  workspaceId: null,
  error: null,
  agent: null,
  sources: {},
  providers: [],
  secrets: {},
  openSettings: (section) => {
    set((s) => ({ open: true, section: section ?? s.section }));
    void import("./customize").then(({ useCustomize }) => useCustomize.getState().closeCustomize());
    void import("./agents").then(({ useAgents }) => useAgents.getState().closeAgents());
    void loadConfig();
  },
  closeSettings: () => set({ open: false }),
  setWriteScope: (writeScope) => set({ writeScope }),
}));

const toast = (text: string, tone: "default" | "success" | "danger" = "default") => useUi.getState().toast(text, tone);

/** Read the active workspace's settings from its Agent. */
export async function loadConfig(): Promise<void> {
  const workspaceId = useWorkspaces.getState().activeId;
  const status = workspaceId ? useWorkspaces.getState().runtime[workspaceId]?.status : undefined;
  if (!workspaceId || status?.state !== "ready") {
    useSettings.setState({ config: null, workspaceId, agent: null, providers: [], error: workspaceId ? t("Agent 进程还没有就绪") : null });
    return;
  }
  try {
    const [config, secrets] = await Promise.all([agent.call(workspaceId, "config/read", {}), desktop.secrets.list()]);
    const { agent: settings, sources } = agentFromConfig(config);
    const previous = useSettings.getState().workspaceId === workspaceId ? useSettings.getState().providers : [];
    const providers = reconcileProviders(previous, providersFromConfig(config, secrets));
    useSettings.setState({ config, workspaceId, agent: settings, sources, secrets, providers, error: null });
  } catch (error) {
    useSettings.setState({ error: describeError(error) });
  }
}

async function write(writes: { key: string; value: unknown }[], scope: WriteScope, quiet: boolean): Promise<boolean> {
  const { workspaceId } = useSettings.getState();
  if (!workspaceId || writes.length === 0) return false;
  try {
    const reloads = new Set<string>();
    for (const { key, value } of writes) reloads.add((await agent.call(workspaceId, "config/write", { scope, key, value })).reload);
    if (!quiet) {
      const file = SCOPE_FILE[scope];
      toast(reloads.has("restart") ? t("已写入 {file}，重启 Agent 进程后生效", { file }) : t("已写入 {file}", { file }));
    }
    return true;
  } catch (error) {
    toast(describeError(error), "danger");
    return false;
  } finally {
    await loadConfig();
  }
}

/** Apply an edit to the settings and write the changed keys to the file being edited. */
export async function updateAgent(fn: (a: AgentSettings) => AgentSettings, keys: SettingKey[], quiet = false): Promise<void> {
  const { config, agent: current, writeScope } = useSettings.getState();
  if (!config || !current) return;
  const next = fn(current);
  useSettings.setState({ agent: next });
  await write(writesFor(config, writeScope, current, next, keys), writeScope, quiet);
}

/** Write just this provider. Nothing from the draft goes into the store until the Agent commits it. */
export async function saveProvider(workspaceId: string, draft: ProviderConfig, plan: ReturnType<typeof providerPlan>): Promise<void> {
  if (plan.blocked) throw new Error(plan.blocked);
  const { scope, profiles, remove, defaultModel, update } = plan;
  const key = draft.key;
  const hasNewKey = draft.enabled && key.kind === "keychain" && key.value && Object.keys(profiles).length > 0;
  if (workspaceId !== useWorkspaces.getState().activeId) throw new Error(t("工作区已经切换，请重新打开模型设置"));
  if (hasNewKey) {
    if (Object.hasOwn(await desktop.secrets.list(), key.name)) throw new Error(t("密钥名称已被使用，请重新填写密钥"));
    await desktop.secrets.set(key.name, key.value!.trim());
  }
  try {
    await agent.call(workspaceId, "models/save", { scope, profiles, remove, defaultModel, replace: update.length > 0 });
  } catch (error) {
    if (hasNewKey) await desktop.secrets.set(key.name, null);
    throw error;
  }
  // Preserve the label across the readback, without publishing the typed credential.
  if (useSettings.getState().workspaceId === workspaceId) {
    const providers = plan.after.map((p) => (p.id === draft.id && p.key.kind === "keychain" ? { ...p, key: { ...p.key, value: undefined } } : p));
    useSettings.setState({ providers });
  }
  if (hasNewKey) {
    try {
      await restartIdleAgents(t("密钥已存进系统凭据存储"));
    } catch (error) {
      toast(t("模型已保存，请重启 Agent 进程。{reason}", { reason: describeError(error) }), "danger");
      await loadConfig();
    }
  } else {
    await loadConfig();
    toast(t("已写入 {file}", { file: SCOPE_FILE[scope] }), "success");
  }
}

/** Restart every workspace's Agent process that has no turn running, so new keys and process settings apply. */
export async function restartIdleAgents(reason: string): Promise<void> {
  const { useSessions } = await import("./sessions");
  const { runtime } = useWorkspaces.getState();
  const views = Object.values(useSessions.getState().views);
  const busy = new Set(views.filter((v) => v.busy).map((v) => v.workspaceId));
  const running = Object.entries(runtime).filter(([, r]) => r.status.state === "ready" || r.status.state === "crashed");
  const restarted: string[] = [];
  for (const [id, r] of running) {
    if (busy.has(id)) continue;
    const trust = r.status.state === "ready" ? r.status.trust : "persisted";
    const status = await desktop.agent.restart(id, trust);
    useWorkspaces.getState().patchRuntime(id, { status });
    restarted.push(id);
  }
  const skipped = running.length - restarted.length;
  toast(
    skipped > 0
      ? t("{reason}。有 {count} 个工作区正在运行，空闲后到「Agent 进程」里重启", { reason, count: skipped })
      : t("{reason}，Agent 进程已重启", { reason }),
    "success",
  );
  await loadConfig();
}

/** Save or revoke trust for a workspace, then restart its Agent so project settings apply or stop applying. */
export async function setWorkspaceTrust(workspaceId: string, trusted: boolean): Promise<void> {
  try {
    await desktop.agent.start(workspaceId);
    await agent.call(workspaceId, "workspace/trust", { trusted });
    const status = await desktop.agent.restart(workspaceId, "persisted");
    useWorkspaces.getState().patchRuntime(workspaceId, { status });
    toast(trusted ? t("已信任这个工作区") : t("已撤销信任"), "success");
  } catch (error) {
    toast(describeError(error), "danger");
  }
  await loadConfig();
}
