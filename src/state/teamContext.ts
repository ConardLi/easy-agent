/**
 * In-process active-team registry.
 *
 * A single object per runtime that encodes "this runtime is currently
 * leading team X". The constraint of one team per runtime is intentional
 * (TeamCreate refuses while a teamContext is set).
 *
 * The team metadata itself lives on disk (TeamFile, see
 * utils/teamHelpers.ts). This module is the in-memory cache that lets
 * tools — SendMessage, AgentTool, the QueryEngine inbox poller —
 * answer "what team am I in?" without a disk read per call.
 *
 * Why runtime state rather than session state:
 *   The team lead IS the main session. Wiring this through app state
 *   would force every tool to thread state through ToolContext, which is
 *   deliberately kept small.
 *
 * Ownership:
 *   The team belongs to the session scope that created it (see
 *   sessionScope.ts). Other sessions in the same runtime see no active team
 *   and cannot create one until the owner disbands it, so mailbox draining
 *   and team tools never act on another session's team.
 */

import { touchTeamHeartbeat } from "../utils/teamHelpers.js";
import { defineRuntimeState } from "./runtimeScope.js";
import { currentSessionScope } from "./sessionScope.js";

export interface TeamContext {
  /** Same as TeamFile.name — the canonical team name. */
  teamName: string;
  /** Lead's deterministic agentId (`<TEAM_LEAD_NAME>@<teamName>`). */
  leadAgentId: string;
  /** Absolute path to `team.json` — handy for status logs. */
  teamFilePath: string;
  /** ms since epoch when the team was created. */
  createdAt: number;
}

type Listener = (ctx: TeamContext | null) => void;

/**
 * Each runtime leads at most one team, from one of its sessions. Team files
 * are on disk under the team's unique name, so two runtimes can each lead
 * their own team; disposing a runtime stops its heartbeat.
 */
const teamState = defineRuntimeState(
  "activeTeam",
  () => ({
    current: null as TeamContext | null,
    ownerScopeId: null as string | null,
    heartbeatTimer: null as ReturnType<typeof setInterval> | null,
    listeners: new Set<Listener>(),
  }),
  (owner) => {
    if (owner.heartbeatTimer) clearInterval(owner.heartbeatTimer);
    owner.heartbeatTimer = null;
    owner.current = null;
    owner.ownerScopeId = null;
    owner.listeners.clear();
  },
);

function notify(): void {
  const owner = teamState();
  for (const l of owner.listeners) {
    try {
      l(owner.current);
    } catch {
      // Never let a UI subscriber break a state transition.
    }
  }
}

/**
 * Set the active team. Throws when a team is already active — TeamCreate
 * enforces the "one team per runtime" rule by checking with
 * `getActiveTeam()` first; this throw is the defense-in-depth backup.
 */
export function setActiveTeam(ctx: TeamContext): void {
  const owner = teamState();
  const scopeId = currentSessionScope().id;
  if (owner.current !== null && owner.ownerScopeId !== scopeId) {
    throw new Error(`Another session in this runtime is leading team "${owner.current.teamName}".`);
  }
  if (owner.current !== null && owner.current.teamName !== ctx.teamName) {
    throw new Error(`Already in team "${owner.current.teamName}". Run TeamDelete before creating a new team.`);
  }
  if (owner.heartbeatTimer) clearInterval(owner.heartbeatTimer);
  owner.current = ctx;
  owner.ownerScopeId = scopeId;
  owner.heartbeatTimer = setInterval(() => {
    if (owner.current?.teamName === ctx.teamName) void touchTeamHeartbeat(ctx.teamName).catch(() => {});
  }, 30_000);
  owner.heartbeatTimer.unref();
  notify();
}

/** Disband the active team. A no-op for sessions that do not own it. */
export function clearActiveTeam(): void {
  const owner = teamState();
  if (owner.current === null || owner.ownerScopeId !== currentSessionScope().id) return;
  if (owner.heartbeatTimer) clearInterval(owner.heartbeatTimer);
  owner.heartbeatTimer = null;
  owner.current = null;
  owner.ownerScopeId = null;
  notify();
}

/** The team led by the current session scope, if any. */
export function getActiveTeam(): TeamContext | null {
  const owner = teamState();
  return owner.current !== null && owner.ownerScopeId === currentSessionScope().id ? owner.current : null;
}

export function isInActiveTeam(): boolean {
  return getActiveTeam() !== null;
}

export function subscribeActiveTeam(listener: Listener): () => void {
  const { listeners } = teamState();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
