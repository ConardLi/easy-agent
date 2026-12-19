import type { Prefs } from "../../src/shared/contract";
import type { StateName } from "./stateSteps";

/** Client states exercised through real Electron windows and isolated workspaces. */
export interface Scenario {
  name: string;
  prefs: Partial<Prefs>;
  requestView?: "context" | "compare";
  resumeModel?: "available" | "empty";
  /** The session's request and decision timeline, with a request opened. */
  timeline?: boolean;
  /** An error or edge state set up through real configuration (see `stateSteps.ts`). */
  state?: StateName;
  /** The English interface: a permission request in a conversation, then the General settings. */
  english?: boolean;
  /** Messages queued behind a running turn, then the command palette. */
  entries?: boolean;
  /** The new-session composer, then an edit waiting for approval. */
  approveEdit?: boolean;
  /** One turn's changes in the Changes panel, then a line comment waiting to be sent. */
  review?: boolean;
  /** The Agent page's tools and extensions tabs, then a tool in the Library with the Agents that use it. */
  agentPages?: boolean;
}

const STATES: StateName[] = ["agent-failed", "missing-key", "mcp-failed", "retrying", "context-full", "untrusted", "long-session"];

export const SCENARIOS: Scenario[] = [
  { name: "first-run-dark", prefs: { theme: "dark" } },
  { name: "first-run-light", prefs: { theme: "light" } },
  { name: "first-run-light-ember", prefs: { theme: "light", accent: "ember" } },
  { name: "first-run-sidebar-off-dark", prefs: { theme: "dark", sidebarOpen: false } },
  { name: "first-run-english-light", prefs: { theme: "light", language: "en" } },
  { name: "conversation-english-dark", prefs: { theme: "dark", language: "en" }, english: true },
  { name: "queue-and-palette-english-light", prefs: { theme: "light", language: "en" }, entries: true },
  { name: "agent-and-library-dark", prefs: { theme: "dark" }, agentPages: true },
  { name: "agent-and-library-english-light", prefs: { theme: "light", language: "en" }, agentPages: true },
  ...(["dark", "light"] as const).flatMap((theme) => [
    { name: `request-context-${theme}`, prefs: { theme }, requestView: "context" as const },
    { name: `request-comparison-${theme}`, prefs: { theme }, requestView: "compare" as const },
    { name: `resume-model-${theme}`, prefs: { theme }, resumeModel: "available" as const },
    { name: `resume-model-empty-${theme}`, prefs: { theme }, resumeModel: "empty" as const },
    { name: `timeline-${theme}`, prefs: { theme }, timeline: true },
    { name: `queue-and-palette-${theme}`, prefs: { theme }, entries: true },
    { name: `new-session-edit-${theme}`, prefs: { theme }, approveEdit: true },
    { name: `review-${theme}`, prefs: { theme }, review: true },
    ...STATES.map((state) => ({ name: `${state}-${theme}`, prefs: { theme }, state })),
  ]),
];

/** Regions that differ for reasons other than styling: native traffic lights and the OS user name. */
export const MASK_SELECTOR = "[data-visual-mask]";
