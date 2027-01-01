/**
 * What the interface asks of the Agent. The views themselves only change
 * through session events (see state/sessions.ts); these functions send the
 * requests and keep the workspace list and saved-session list current.
 */

import type { ImageInput, InteractionResponse, RewindResult, RewindScope, SessionCheckpoint, SessionEvent, SessionHarnessCheck } from "../../shared/agent";
import { t, tc } from "../../shared/i18n";
import { agent, describeError, needsSessionModel } from "../agent/client";
import { exportMarkdown } from "../agent/projector/derive";
import { compactSummary, promptOf, promptTitle } from "../agent/projector/messages";
import { blocksOf, endedByExit, statusOf, viewFromState, withHistory } from "../agent/projector/session";
import { titleOf } from "../features/workspace/sessionList";
import { modes, nextMode } from "../lib/modes";
import type { UiAction } from "../lib/slash";
import type { Effort, StandardMode } from "../agent/viewModel";
import { desktop } from "../lib/desktop";
import { clearDraft, draftKey } from "./composerDraft";
import { cancelTask, recoverOnExit, startQueue, useQueue } from "./queue";
import { useSessions } from "./sessions";
import { draftMode } from "./draftMode";
import { type ResumeModelRequest, type RewindRequest, useUi } from "./ui";
import { defaultAgentOf, primaryAgentOf, useWorkspaces } from "./workspaces";

const toast = (text: string, tone: "default" | "success" | "danger" = "default") => useUi.getState().toast(text, tone);
const fail = (error: unknown) => toast(describeError(error), "danger");
let sessionSelection = 0;

// ─── Events ───────────────────────────────────────────────────────────────

let pending: { workspaceId: string; event: SessionEvent }[] = [];
let frame = 0;
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Apply streamed events once per animation frame instead of once per token. */
function enqueue(workspaceId: string, event: SessionEvent): void {
  pending.push({ workspaceId, event });
  if (event.type === "turn_completed") scheduleRefresh(workspaceId);
  if (event.type === "turn_completed" || event.type === "request_opened") void notify(event.sessionId, event.type);
  if (frame) return;
  frame = requestAnimationFrame(flushEvents);
}

/** Apply the events waiting for the next frame now. */
function flushEvents(): void {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  const batch = pending;
  pending = [];
  if (!batch.length) return;
  useSessions.getState().applyEvents(batch);
  for (const { workspaceId, event } of batch) {
    if (event.type === "session_replaced") void restoreHistory(workspaceId, event.sessionId);
  }
}

function scheduleRefresh(workspaceId: string): void {
  clearTimeout(refreshTimers.get(workspaceId));
  refreshTimers.set(
    workspaceId,
    setTimeout(() => void refreshSessions(workspaceId), 300),
  );
}

/** A system notification when a session finishes or needs an answer while the window is in the background. */
async function notify(sessionId: string, kind: "turn_completed" | "request_opened"): Promise<void> {
  const { usePrefs } = await import("./prefs");
  if (!usePrefs.getState().notifyOnFinish || document.hasFocus()) return;
  const title = titleOf(sessionId);
  const notification = new Notification(kind === "request_opened" ? t("Easy Agent 在等你确认") : t("Easy Agent 完成了一轮"), { body: title, silent: false });
  notification.onclick = () => {
    window.focus();
    const view = useSessions.getState().views[sessionId];
    if (view) void openSession(view.workspaceId, sessionId);
  };
}

// ─── Workspaces ───────────────────────────────────────────────────────────

export async function bootstrap(): Promise<void> {
  desktop.agent.onEvent(({ workspaceId, event }) => enqueue(workspaceId, event));
  startQueue();
  void import("./timeline").then((m) => m.followTrace());
  desktop.agent.onStatus((workspaceId, status, agentName) => {
    if (status.state === "crashed") endTurnsOf(status.sessions ?? []);
    if (agentName !== null) {
      const { agentHosts = {} } = useWorkspaces.getState().runtime[workspaceId] ?? {};
      useWorkspaces.getState().patchRuntime(workspaceId, { agentHosts: { ...agentHosts, [agentName]: status } });
      return;
    }
    useWorkspaces.getState().patchRuntime(workspaceId, { status });
    if (status.state === "ready") {
      void refreshSessions(workspaceId);
      void loadAgents(workspaceId);
      void import("./customize").then((m) => m.loadInventory(workspaceId));
      if (workspaceId === useWorkspaces.getState().activeId) void import("./settings").then((m) => m.loadConfig());
    }
  });
  // A rename, archive, or title written after a first turn: list the sessions again.
  desktop.agent.onSessionUpdated(({ workspaceId }) => scheduleRefresh(workspaceId));
  followWaiting();
  desktop.agent.onLog(({ level, message }) => {
    if (level === "error") toast(message, "danger");
    else console.warn(message);
  });
  desktop.workspaces.onChange((state) => useWorkspaces.setState(state));

  const state = await desktop.workspaces.get();
  useWorkspaces.setState(state);
  const { usePrefs } = await import("./prefs");
  if (state.activeId && usePrefs.getState().reopenLastWorkspace) await showWorkspace(state.activeId, { reopenLast: true });
}

/**
 * Turns that were running in a process that exited: no event will end them,
 * so end them here. `sessionIds` are the sessions that process had open; what
 * it sent before exiting is applied first.
 */
function endTurnsOf(sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return;
  recoverOnExit(sessionIds);
  flushEvents();
  useSessions.setState((s) => {
    let views = s.views;
    for (const id of sessionIds) {
      const view = views[id];
      if (view && (view.busy || view.pendingRequests.length || view.progress?.background)) views = { ...views, [id]: endedByExit(view) };
    }
    return views === s.views ? s : { views };
  });
}

/** Start the workspace's Agent, load its sessions, and pick the conversation to show. */
async function showWorkspace(id: string, { reopenLast = false } = {}): Promise<void> {
  const selection = sessionSelection;
  const { patchRuntime } = useWorkspaces.getState();
  void desktop.workspaces.branch(id).then((branch) => patchRuntime(id, { branch }));
  const status = await desktop.agent.start(id);
  patchRuntime(id, { status });
  if (status.state !== "ready") return;
  void import("./customize").then((m) => m.loadInventory(id));
  await loadAgents(id);
  await adoptOpenSessions(id);
  await refreshSessions(id);
  const workspace = useWorkspaces.getState().workspaces.find((w) => w.id === id);
  const last = workspace?.lastSessionId;
  if (
    reopenLast &&
    selection === sessionSelection &&
    useWorkspaces.getState().activeId === id &&
    last &&
    useWorkspaces.getState().runtime[id]?.sessions?.some((s) => s.sessionId === last)
  )
    await openSession(id, last);
}

/** Fetch earlier turns only when an opened conversation starts at a compaction.
 * Never replace the live view with state captured before the disk read. */
async function restoreHistory(workspaceId: string, sessionId: string): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view || view.archived.length || compactSummary(view.messages) === undefined) return;
  try {
    const history = await agent.call(workspaceId, "session/history", { sessionId });
    if (!history.segments.length) return;
    useSessions.setState((s) => {
      const current = s.views[sessionId];
      if (!current || current.workspaceId !== workspaceId || current.archived !== view.archived) return s;
      return { views: { ...s.views, [sessionId]: withHistory(current, history) } };
    });
  } catch (error) {
    // A missing transcript must not prevent access to the active session.
    fail(error);
  }
}

/** Sessions the Agent processes still have open, e.g. after the window reloaded. */
async function adoptOpenSessions(workspaceId: string): Promise<void> {
  for (const { sessionId, agent: agentName } of await desktop.agent.openSessions(workspaceId)) {
    if (useSessions.getState().views[sessionId]) continue;
    try {
      const { state, seq } = await agent.snapshot(workspaceId, sessionId);
      useSessions.setState((s) => ({
        views: { ...s.views, [sessionId]: viewFromState(workspaceId, state, seq) },
        agentOf: { ...s.agentOf, [sessionId]: agentName },
      }));
      await restoreHistory(workspaceId, sessionId);
    } catch {
      // Closed in the meantime.
    }
  }
}

/** The workspace's saved sessions, archived ones included; the sidebar keeps those apart. */
export async function refreshSessions(workspaceId: string): Promise<void> {
  try {
    const { sessions } = await agent.call(workspaceId, "session/list", { includeArchived: true });
    useWorkspaces.getState().patchRuntime(workspaceId, { sessions });
  } catch (error) {
    console.warn(describeError(error));
  }
}

/** The Agents a new session can pick from. */
export async function loadAgents(workspaceId: string): Promise<void> {
  try {
    const { harnesses } = await agent.call(workspaceId, "harness/list", {});
    useWorkspaces.getState().patchRuntime(workspaceId, { agents: harnesses });
  } catch (error) {
    console.warn(describeError(error));
  }
}

export async function openFolder(): Promise<void> {
  const workspace = await desktop.workspaces.openFolder();
  if (!workspace) return;
  newSession();
  await showWorkspace(workspace.id);
}

/** Show a workspace that was just added, e.g. a cloned repository. */
export async function openAddedWorkspace(id: string): Promise<void> {
  newSession();
  await showWorkspace(id);
}

export async function switchWorkspace(id: string): Promise<void> {
  if (useWorkspaces.getState().activeId === id) return newSession();
  await desktop.workspaces.activate(id);
  newSession();
  await showWorkspace(id, { reopenLast: true });
}

/** Trust decisions are made when the Agent initializes, so trusting restarts it. */
/** Open the active workspace in the editor chosen in Settings, or the first one installed. */
export async function openInEditor(workspaceId = useWorkspaces.getState().activeId): Promise<void> {
  if (!workspaceId) return toast(t("先打开一个工作区"));
  try {
    if (await desktop.app.openInEditor(workspaceId)) return;
    toast(t("没有找到编辑器，在设置里选一个"));
    const { useSettings } = await import("./settings");
    useSettings.getState().openSettings("general");
  } catch (error) {
    fail(error);
  }
}

export async function trustWorkspace(workspaceId: string): Promise<void> {
  const status = await desktop.agent.restart(workspaceId, "session");
  useWorkspaces.getState().patchRuntime(workspaceId, { status });
  if (status.state === "ready") toast(t("已信任这个工作区，直到退出应用"), "success");
}

export async function restartAgent(workspaceId: string): Promise<void> {
  const current = useWorkspaces.getState().runtime[workspaceId]?.status;
  const trust = current?.state === "ready" ? current.trust : "persisted";
  const status = await desktop.agent.restart(workspaceId, trust);
  useWorkspaces.getState().patchRuntime(workspaceId, { status });
}

// ─── Sessions ─────────────────────────────────────────────────────────────

const activeWorkspaceId = () => useWorkspaces.getState().activeId;

function remember(workspaceId: string, sessionId: string): void {
  void desktop.workspaces.update(workspaceId, { lastSessionId: sessionId });
}

/** Show the new-session page; the next session runs with the workspace's default Agent unless one is picked. */
export function newSession(): void {
  sessionSelection++;
  useUi.setState({ resumeModel: null });
  useSessions.setState((s) => ({ activeId: null, draft: { ...s.draft, agent: undefined, mode: undefined } }));
}

/** What to tell the user when a session continues with an Agent other than the one it last ran with, or a changed one. */
export function agentNotice(check: SessionHarnessCheck | undefined): string | null {
  if (!check || check.status === "same") return null;
  const { recorded, current } = check;
  if (check.status === "changed") {
    const changes = check.changed.slice(0, 8).join(t("、"));
    return check.changed.length > 8
      ? t("Agent「{agent}」的设置在这个会话上次运行后改过：{changes} 等 {count} 项", { agent: current.name, changes, count: check.changed.length })
      : t("Agent「{agent}」的设置在这个会话上次运行后改过：{changes}", { agent: current.name, changes });
  }
  if (check.status === "deleted")
    return t("这个会话原来用的 Agent「{recorded}」已经删除，改用 {current} 继续", { recorded: recorded.name, current: current.name });
  return t("这个会话原来用的 Agent「{recorded}」现在用不了，改用 {current} 继续", { recorded: recorded.name, current: current.name });
}

export function dismissAgentNotice(sessionId: string): void {
  useSessions.setState((s) => {
    const { [sessionId]: _, ...agentNotices } = s.agentNotices;
    return { agentNotices };
  });
}

/**
 * The Agent to reopen a saved session with: the one it last ran with, when
 * that Agent still resolves; otherwise the workspace's default Agent, and
 * the resume result says what changed.
 */
function resumeAgentOf(workspaceId: string, sessionId: string): string | undefined {
  const runtime = useWorkspaces.getState().runtime[workspaceId];
  const recorded = runtime?.sessions?.find((s) => s.sessionId === sessionId)?.harness.name;
  if (!recorded || recorded === primaryAgentOf(runtime)) return undefined;
  const known = runtime?.agents?.find((a) => a.name === recorded);
  return known && known.errors.length === 0 ? recorded : undefined;
}

async function openSavedSession(workspaceId: string, sessionId: string, model?: string): Promise<void> {
  const selection = ++sessionSelection;
  const { views } = useSessions.getState();
  if (!views[sessionId]) {
    const picked = resumeAgentOf(workspaceId, sessionId);
    const { state, harness } = await agent.call(workspaceId, "session/resume", {
      sessionId,
      autoTitle: true,
      ...(picked ? { agent: picked } : {}),
      ...(model ? { model } : {}),
    });
    const notice = agentNotice(harness) ? harness : undefined;
    const runsWith = harness?.current.name ?? picked ?? primaryAgentOf(useWorkspaces.getState().runtime[workspaceId]);
    // The snapshot event may still be queued for the next frame; seed the view from the response.
    useSessions.setState((s) => ({
      views: s.views[sessionId] ? s.views : { ...s.views, [sessionId]: viewFromState(workspaceId, state, -1) },
      agentOf: { ...s.agentOf, [sessionId]: runsWith },
      agentNotices: notice ? { ...s.agentNotices, [sessionId]: notice } : s.agentNotices,
    }));
  }
  await restoreHistory(workspaceId, sessionId);
  if (selection !== sessionSelection || useWorkspaces.getState().activeId !== workspaceId) return;
  useSessions.setState((s) => {
    const { [sessionId]: _, ...unread } = s.unread;
    return { activeId: sessionId, unread };
  });
  remember(workspaceId, sessionId);
}

export async function openSession(workspaceId: string, sessionId: string): Promise<void> {
  useUi.setState({ resumeModel: null });
  const selection = sessionSelection + 1;
  try {
    await openSavedSession(workspaceId, sessionId);
  } catch (error) {
    if (selection !== sessionSelection || useWorkspaces.getState().activeId !== workspaceId) return;
    if (!needsSessionModel(error)) return fail(error);
    const saved = useWorkspaces.getState().runtime[workspaceId]?.sessions?.find((s) => s.sessionId === sessionId);
    useUi.setState({
      resumeModel: { workspaceId, sessionId, savedModel: saved?.model ?? "", title: saved?.title || promptTitle(saved?.firstPrompt) || tc("历史会话", "one") },
    });
  }
}

export async function resumeWithModel(request: ResumeModelRequest, model: string): Promise<string | null> {
  try {
    await openSavedSession(request.workspaceId, request.sessionId, model);
    if (useUi.getState().resumeModel === request) useUi.setState({ resumeModel: null });
    await refreshSessions(request.workspaceId);
    return null;
  } catch (error) {
    return needsSessionModel(error) ? t("这个模型配置已不可用，请刷新列表后重新选择。") : describeError(error);
  }
}

/** Choosing a fresh conversation also stops startup from retrying this saved one. */
export async function skipSessionRecovery(request: ResumeModelRequest): Promise<void> {
  newSession();
  await desktop.workspaces.update(request.workspaceId, { lastSessionId: null }).catch(fail);
}

/** The calls that put a session at an effort level: thinking on or off, then the effort itself. */
async function applyEffort(workspaceId: string, sessionId: string, effort: Effort): Promise<void> {
  await agent.call(workspaceId, "session/setThinking", { sessionId, thinking: effort === "off" ? "off" : "on" });
  if (effort !== "off") await agent.call(workspaceId, "session/setEffort", { sessionId, effort: effort === "default" ? null : effort });
}

/** Prepare an empty session without switching away from the draft until the user accepts. */
async function prepareDraft(workspaceId: string) {
  const selection = sessionSelection;
  const { draft } = useSessions.getState();
  const runtime = useWorkspaces.getState().runtime[workspaceId];
  const runsWith = draft.agent ?? defaultAgentOf(runtime);
  const created = await agent.call(workspaceId, "session/create", {
    ...(draft.mode ? { permissionMode: draft.mode } : {}),
    autoTitle: true,
    ...(draft.model ? { model: draft.model } : {}),
    ...(runsWith !== primaryAgentOf(runtime) ? { agent: runsWith } : {}),
  });
  const id = created.sessionId;
  let activated = false;
  const isCurrent = () => selection === sessionSelection && activeWorkspaceId() === workspaceId && !useSessions.getState().activeId;
  const discard = async () => {
    if (activated) return;
    await agent.call(workspaceId, "session/close", { sessionId: id }).catch(fail);
    flushEvents();
    useSessions.setState((s) => {
      const { [id]: _, ...views } = s.views;
      return { views };
    });
  };
  const activate = () => {
    if (!isCurrent()) return false;
    activated = true;
    useSessions.setState((s) => ({
      activeId: id,
      views: s.views[id] ? s.views : { ...s.views, [id]: viewFromState(workspaceId, created.state, -1) },
      agentOf: { ...s.agentOf, [id]: runsWith },
    }));
    remember(workspaceId, id);
    return true;
  };
  try {
    if (draft.effort !== "default") await applyEffort(workspaceId, id, draft.effort);
    return { id, state: created.state, activate, discard, isCurrent };
  } catch (error) {
    await discard();
    throw error;
  }
}

/** Bind the confirmation to the session whose actual execution boundaries are on screen. */
export async function previewYolo(workspaceId: string, activeId: string | null) {
  const draft = activeId ? null : await prepareDraft(workspaceId);
  const sessionId = activeId ?? draft!.id;
  const state = draft?.state ?? (await agent.call(workspaceId, "session/state", { sessionId }));
  const current = () => (draft ? draft.isCurrent() : activeWorkspaceId() === workspaceId && useSessions.getState().activeId === sessionId);
  return {
    scope: state.permissionScope,
    pending: state.pendingRequests.length > 0,
    discard: () => draft?.discard(),
    confirm: async () => {
      if (!current() || !state.permissionScope || state.permissionScope.yoloBlockedReason) return false;
      const live = await agent.call(workspaceId, "session/state", { sessionId });
      if (!current() || JSON.stringify(live.permissionScope) !== JSON.stringify(state.permissionScope))
        throw new Error(t("访问范围已变化，请重新查看后确认。"));
      await agent.call(workspaceId, "session/setPermissionMode", { sessionId, mode: "yolo", confirmYolo: true, scopeRevision: state.permissionScope.revision });
      return draft ? draft.activate() : true;
    },
  };
}

export async function revokeGrant(sessionId: string, grantId: string) {
  const view = activeView();
  if (!view || view.id !== sessionId) return;
  await agent.call(view.workspaceId, "session/revokePermissionGrant", { sessionId, grantId }).catch(fail);
}

export async function sendMessage(text: string, images: ImageInput[] = []): Promise<boolean> {
  const workspaceId = activeWorkspaceId();
  const input = text.trim();
  if (!workspaceId || (!input && images.length === 0)) return false;
  let sessionId = useSessions.getState().activeId;
  try {
    if (!sessionId) {
      const draft = await prepareDraft(workspaceId);
      if (!draft.activate()) {
        await draft.discard();
        return false;
      }
      sessionId = draft.id;
    }
    // The reply streams in as events; the returned turn result is not needed.
    void agent.call(workspaceId, "session/send", { sessionId, input, ...(images.length ? { images } : {}) }).catch(fail);
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

/**
 * Stop the active session's turn. Messages queued behind it go back into the
 * composer, since stopping usually means the plan changed; `sendQueued` keeps
 * them queued so the first goes out right after the stop.
 */
export async function interrupt({ sendQueued = false } = {}): Promise<void> {
  const view = useSessions.getState().activeId ? useSessions.getState().views[useSessions.getState().activeId!] : undefined;
  if (!view) return;
  if (!sendQueued) return cancelTask(view.id);
  await agent.call(view.workspaceId, "session/interrupt", { sessionId: view.id }).catch(fail);
}

/** Mode, model, and effort switch right away, also while a turn runs; a new session takes them from the draft. */
async function changeActive(
  apply: (workspaceId: string, sessionId: string) => Promise<unknown>,
  draftPatch: Parameters<ReturnType<typeof useSessions.getState>["setDraft"]>[0],
): Promise<boolean> {
  const { activeId, views, setDraft } = useSessions.getState();
  const view = activeId ? views[activeId] : undefined;
  if (!view) {
    setDraft(draftPatch);
    return !draftPatch.mode || draftMode() === draftPatch.mode;
  }
  try {
    await apply(view.workspaceId, view.id);
    return useSessions.getState().activeId === view.id;
  } catch (error) {
    fail(error);
    return false;
  }
}

export async function retryAutoReview(sessionId: string): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  try {
    await agent.call(view.workspaceId, "session/retryAutoReview", { sessionId });
    toast(t("下次调用将重新审核，当前请求仍需手动确认。"));
  } catch (error) {
    fail(error);
  }
}

export const setMode = (mode: StandardMode) =>
  changeActive((workspaceId, sessionId) => agent.call(workspaceId, "session/setPermissionMode", { sessionId, mode }), { mode });
/** Step to the next permission mode, as ⇧Tab in the composer and ⌘. anywhere in the window do. */
export function cycleMode(): void {
  const view = activeView();
  const mode = nextMode(view ? view.permissionMode : draftMode());
  void setMode(mode).then((changed) => {
    if (changed) toast(t("权限模式：{mode}", { mode: modes().find((m) => m.id === mode)?.label ?? mode }));
  });
}

export const setModel = (model: string) =>
  changeActive((workspaceId, sessionId) => agent.call(workspaceId, "session/setModel", { sessionId, model }), { model });
export const setEffort = (effort: Effort) => changeActive((workspaceId, sessionId) => applyEffort(workspaceId, sessionId, effort), { effort });

// The resolve event is rendered next frame. A second keypress in the meantime
// must not overwrite the decision that the Agent actually accepted.
const answering = new Set<string>();

/** Answer a permission, plan, or question request; the card resolves when the Agent says so. */
export async function respond(sessionId: string, requestId: string, response: InteractionResponse): Promise<void> {
  const { views, responses } = useSessions.getState();
  const view = views[sessionId];
  if (!view?.pendingRequests.some((request) => request.id === requestId) || answering.has(requestId) || responses[requestId]) return;
  answering.add(requestId);
  try {
    const { outcome } = await agent.call(view.workspaceId, "session/respond", { sessionId, requestId, response });
    if (outcome === "resolved") useSessions.setState((s) => ({ responses: { ...s.responses, [requestId]: response } }));
    else toast(t("这个请求已经结束了"));
  } catch (error) {
    fail(error);
  } finally {
    answering.delete(requestId);
  }
}

export async function stopBackgroundAgent(sessionId: string, agentId: string): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  try {
    const { stopped } = await agent.call(view.workspaceId, "session/stopBackgroundAgent", { sessionId, agentId });
    toast(stopped ? t("已停止后台 Agent") : t("这个后台 Agent 已经结束了"));
  } catch (error) {
    fail(error);
  }
}

/** Run a local command (`compact`, `clear`, `init`, …) in the active session. */
export async function runCommand(name: string, args: string[] = []): Promise<void> {
  const view = useSessions.getState().activeId ? useSessions.getState().views[useSessions.getState().activeId!] : undefined;
  if (!view) return;
  if (view.busy) return toast(t("这一轮结束后再操作"));
  await agent.call(view.workspaceId, "session/command", { sessionId: view.id, name, args }).catch(fail);
}

export async function renameSession(workspaceId: string, sessionId: string, title: string): Promise<void> {
  try {
    await agent.call(workspaceId, "session/rename", { sessionId, title });
    await refreshSessions(workspaceId);
  } catch (error) {
    fail(error);
  }
}

/**
 * Archive a session, or bring it back. Archiving the session on screen
 * leaves it for a new one; it stays open and can be found under 已归档.
 */
export async function archiveSession(workspaceId: string, sessionId: string, archived: boolean): Promise<void> {
  try {
    await agent.call(workspaceId, "session/archive", { sessionId, archived });
    await refreshSessions(workspaceId);
    if (archived && useSessions.getState().activeId === sessionId) newSession();
    toast(archived ? t("会话已归档") : t("会话已恢复"), "success");
  } catch (error) {
    fail(error);
  }
}

/** Sessions that wait for the user's approval or answer, on the Dock or taskbar icon. */
function followWaiting(): void {
  let shown = 0;
  const update = () => {
    const count = Object.values(useSessions.getState().views).filter((view) => statusOf(view) === "waiting").length;
    if (count === shown) return;
    shown = count;
    void desktop.app.setBadge(count).catch(() => {});
  };
  useSessions.subscribe(update);
  update();
}

export async function forkSession(workspaceId: string, sessionId: string, title?: string): Promise<void> {
  try {
    const { session } = await agent.call(workspaceId, "session/fork", { sessionId, ...(title ? { title: t("{title}（分叉）", { title }) } : {}) });
    await refreshSessions(workspaceId);
    await openSession(workspaceId, session.sessionId);
    toast(t("已分叉为新会话"), "success");
  } catch (error) {
    fail(error);
  }
}

// ─── Rewind ───────────────────────────────────────────────────────────────

/** Prompts the session can go back to, or null when the Agent could not say. */
export async function loadCheckpoints(sessionId: string): Promise<SessionCheckpoint[] | null> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return null;
  try {
    return (await agent.call(view.workspaceId, "session/checkpoints", { sessionId })).checkpoints;
  } catch (error) {
    fail(error);
    return null;
  }
}

/** Ask to rewind; the confirmation dialog shows what would change and runs it. Without a checkpoint, every file change of the session is undone. */
export function requestRewind(sessionId: string, checkpoint: SessionCheckpoint | null, scope: RewindScope, followUp?: "edit" | "regenerate"): void {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  if (view.busy) {
    toast(t("这一轮结束后再操作"));
    return;
  }
  const prompt = checkpoint ? promptOf(view.messages[checkpoint.messageIndex]) : null;
  useUi.getState().setRewind({
    workspaceId: view.workspaceId,
    sessionId,
    scope,
    ...(checkpoint ? { to: checkpoint.id } : {}),
    ...(followUp && prompt ? { followUp: { kind: followUp, ...prompt } } : {}),
  });
}

/**
 * Ask to restore one file: to before the turn whose prompt sits at
 * `messageIndex`, or to before the session first changed it.
 */
export async function requestFileRewind(sessionId: string, path: string, messageIndex: number | null): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  if (view.busy) return toast(t("这一轮结束后再操作"));
  let to: string | undefined;
  if (messageIndex !== null) {
    const checkpoints = await loadCheckpoints(sessionId);
    if (!checkpoints) return;
    const checkpoint = checkpoints.find((c) => c.messageIndex === messageIndex);
    if (!checkpoint?.files) return toast(t("这一轮开始前没有文件检查点，不能单独回退"));
    to = checkpoint.id;
  }
  useUi.getState().setRewind({ workspaceId: view.workspaceId, sessionId, scope: "files", ...(to ? { to } : {}), paths: [path] });
}

const rewindParams = (request: RewindRequest) => ({
  sessionId: request.sessionId,
  scope: request.scope,
  ...(request.to ? { toMessage: request.to } : {}),
  ...(request.paths ? { paths: request.paths } : {}),
});

/** What the rewind would change, without changing anything. */
export async function previewRewind(request: RewindRequest): Promise<RewindResult | null> {
  try {
    return await agent.call(request.workspaceId, "session/rewind", { ...rewindParams(request), dryRun: true });
  } catch (error) {
    fail(error);
    return null;
  }
}

export async function applyRewind(request: RewindRequest): Promise<boolean> {
  try {
    await agent.call(request.workspaceId, "session/rewind", rewindParams(request));
  } catch (error) {
    fail(error);
    return false;
  }
  const { followUp } = request;
  if (followUp?.kind === "regenerate") {
    void agent
      .call(request.workspaceId, "session/send", {
        sessionId: request.sessionId,
        input: followUp.text,
        ...(followUp.images.length ? { images: followUp.images } : {}),
      })
      .catch(fail);
    return true;
  }
  if (followUp?.kind === "edit") useUi.getState().injectComposer(followUp.text, followUp.images);
  if (request.scope === "both") toast(t("已回退到这条消息之前，文件改动一并撤销"), "success");
  else if (request.scope === "conversation") toast(t("已回退到这条消息之前"), "success");
  return true;
}

/** Run the last prompt again from where it started; asks first when that restores files. */
export async function regenerate(sessionId: string): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  if (view.busy) return toast(t("这一轮结束后再操作"));
  const checkpoints = await loadCheckpoints(sessionId);
  if (!checkpoints) return;
  const last = checkpoints[checkpoints.length - 1];
  if (!last) return toast(t("上下文清空或压缩后，之前的消息不能重新生成"));
  const prompt = promptOf(view.messages[last.messageIndex]);
  const request: RewindRequest = {
    workspaceId: view.workspaceId,
    sessionId,
    to: last.id,
    scope: last.files ? "both" : "conversation",
    followUp: { kind: "regenerate", ...prompt },
  };
  const preview = await previewRewind(request);
  if (!preview) return;
  if (preview.files.paths.length > 0) useUi.getState().setRewind(request);
  else await applyRewind(request);
}

/** A new session holding the conversation before this prompt; the prompt waits in the composer. The files stay. */
export async function forkFrom(sessionId: string, checkpoint: SessionCheckpoint): Promise<void> {
  const view = useSessions.getState().views[sessionId];
  if (!view) return;
  const prompt = promptOf(view.messages[checkpoint.messageIndex]);
  try {
    const { session } = await agent.call(view.workspaceId, "session/fork", {
      sessionId,
      fromMessage: checkpoint.id,
      title: t("{title}（分叉）", { title: titleOf(sessionId) }),
    });
    await refreshSessions(view.workspaceId);
    await openSession(view.workspaceId, session.sessionId);
    useUi.getState().injectComposer(prompt.text, prompt.images);
    toast(t("已从这条消息分叉为新会话"), "success");
  } catch (error) {
    fail(error);
  }
}

export async function deleteSession(workspaceId: string, sessionId: string): Promise<void> {
  try {
    // A session must be closed before its files can go.
    if (useSessions.getState().views[sessionId]) {
      await agent.call(workspaceId, "session/close", { sessionId });
      useSessions.setState((s) => {
        const { [sessionId]: _, ...views } = s.views;
        return { views, activeId: s.activeId === sessionId ? null : s.activeId };
      });
    }
    await agent.call(workspaceId, "session/delete", { sessionId });
    useQueue.getState().take(sessionId, "all");
    clearDraft(draftKey(workspaceId, sessionId));
    await refreshSessions(workspaceId);
    toast(t("会话已删除"));
  } catch (error) {
    fail(error);
  }
}

export async function togglePin(workspaceId: string, sessionId: string): Promise<void> {
  const workspace = useWorkspaces.getState().workspaces.find((w) => w.id === workspaceId);
  if (!workspace) return;
  const pinned = workspace.pinnedSessions.includes(sessionId)
    ? workspace.pinnedSessions.filter((id) => id !== sessionId)
    : [...workspace.pinnedSessions, sessionId];
  await desktop.workspaces.update(workspaceId, { pinnedSessions: pinned });
}

// ─── Session tools ────────────────────────────────────────────────────────

const activeView = () => {
  const { activeId, views } = useSessions.getState();
  return activeId ? views[activeId] : undefined;
};

export async function copyLastReply(): Promise<void> {
  const view = activeView();
  const last = view ? [...blocksOf(view)].reverse().find((b) => b.kind === "assistant") : undefined;
  if (last?.kind !== "assistant") return toast(t("还没有回复可以复制"));
  await navigator.clipboard.writeText(last.text);
  toast(t("已复制到剪贴板"));
}

export async function exportSession(sessionId = useSessions.getState().activeId): Promise<void> {
  const view = sessionId ? useSessions.getState().views[sessionId] : undefined;
  if (!view) return toast(t("先打开这个会话再导出"));
  const title = titleOf(view.id);
  const path = await desktop.app.saveText(`${title.slice(0, 40)}.md`, exportMarkdown(view, title));
  if (path) toast(t("已导出"), "success");
}

/** UI aliases typed after `/` that do not need the composer. Returns false for the composer's own pickers and modes. */
export function runUiAction(action: UiAction): boolean {
  const { setRightPanel } = useUi.getState();
  const panel = (tab: "context" | "changes" | "tasks" | "agents") => (activeView() ? setRightPanel(true, tab) : toast(t("先开始一个会话")));
  switch (action) {
    case "model":
    case "effort":
    case "plan":
    case "auto":
      return false;
    case "context":
      panel("context");
      break;
    case "changes":
      panel("changes");
      break;
    case "tasks":
      panel("tasks");
      break;
    case "background":
      panel("agents");
      break;
    case "new":
      newSession();
      break;
    case "clear":
      void runCommand("clear");
      break;
    case "export":
      void exportSession();
      break;
    case "copy":
      void copyLastReply();
      break;
    case "rewind":
      toast(t("在你的消息上悬停，点回退按钮"));
      break;
    case "resume":
      toast(t("在左侧会话列表里选择要继续的会话"));
      break;
    case "skills":
    case "mcp":
    case "plugins":
    case "hooks":
    case "rules":
    case "tools":
      void import("./customize").then(({ useCustomize }) => useCustomize.getState().openCustomize(action));
      break;
    case "permissions":
      void openSettingsAt("permissions");
      break;
    case "output-style":
      void openSettingsAt("behavior");
      break;
    case "doctor":
      void openSettingsAt("about");
      break;
    case "help":
      void openSettingsAt("shortcuts");
      break;
    default:
      void openSettingsAt();
  }
  return true;
}

async function openSettingsAt(section?: import("./settings").SettingsSection): Promise<void> {
  const { useSettings } = await import("./settings");
  useSettings.getState().openSettings(section);
}
