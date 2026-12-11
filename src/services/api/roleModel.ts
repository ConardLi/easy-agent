/**
 * The model of a request made beside the main loop: the Auto Mode classifier,
 * compaction, and WebFetch's extraction pass. Each reads its role from the
 * Agent (`model.roles.<role>`, set by an Agent spec, by `modelRoles` in a
 * settings file, or for the classifier by `EASY_AGENT_AUTO_MODE_MODEL`).
 * Without a role, the request uses the model of the conversation it serves,
 * else the Agent's main model, as it always has.
 *
 * The role's profile is resolved like any other: its connection, credentials,
 * and capabilities come from `models.<id>`. A role that names no usable
 * profile fails with a `ConfigurationError` that says where the role was set.
 */

import { randomUUID } from "node:crypto";
import { activeHarness } from "../../harness/active.js";
import { recordDecision } from "../../trace/decisions.js";
import type { ResolvedHarnessValue } from "../../harness/resolve.js";
import { ConfigurationError } from "../../config/values.js";
import type { RequestRole } from "../../trace/requestTrace.js";
import { resolveProfile, type ModelProfile } from "./providers/profile.js";

export type SideRequestRole = RequestRole["name"];

export interface SideRequestModel {
  /** Profile ID to request, or undefined for the Agent's main model. */
  model: string | undefined;
  /** The role and where the model came from, for the request record. */
  role: RequestRole;
  /** The role's resolved profile; only when a role is set. */
  profile?: ModelProfile;
  /** Id for the request made with this model; pass it as `trace.requestId` so the routing decision names it. */
  requestId: string;
}

const SETTINGS_LAYERS = new Set(["user", "project", "local", "flag", "policy"]);

/** Where a role value came from, as a request record shows it. */
function sourceLabel(entry: ResolvedHarnessValue): string {
  return entry.detail ? `${entry.source}:${entry.detail}` : entry.source;
}

/** The field and source a configuration error names for a role value. */
function locationOf(role: SideRequestRole, entry: ResolvedHarnessValue): { field: string; source: string } {
  if (entry.source === "harness") return { field: `model.roles.${role}`, source: `Agent "${entry.detail}"` };
  if (entry.source === "environment") return { field: entry.detail ?? `model.roles.${role}`, source: "environment" };
  if (SETTINGS_LAYERS.has(entry.source)) {
    return { field: entry.detail ?? `modelRoles.${role}`, source: `${entry.source} settings` };
  }
  return { field: `model.roles.${role}`, source: entry.source };
}

/** The remedy part of a configuration error, without its own field. */
function remedyOf(error: ConfigurationError): string {
  const prefix = `${error.field}${error.source ? ` (${error.source})` : ""}: `;
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
}

/**
 * The model for a request of `role`: the Agent's role when it sets one, else
 * `conversationModel` (the session's or sub-agent's model), else the Agent's
 * main model. With a role set, its profile is resolved here, so a role that
 * names a missing or broken profile fails before anything is sent, naming
 * the setting to fix.
 */
export async function resolveSideRequestModel(
  role: SideRequestRole,
  conversationModel: string | undefined,
  cwd?: string,
  requestId: string = randomUUID(),
): Promise<SideRequestModel> {
  const entry = activeHarness().values[`model.roles.${role}`];
  const value = entry?.value;
  const roleSet = Boolean(entry && typeof value === "string" && value.trim());
  const candidates = [
    { source: roleSet && entry ? sourceLabel(entry) : `model.roles.${role}`, set: roleSet },
    { source: "session", set: Boolean(conversationModel) },
    { source: "main", set: true },
  ];
  const record = (outcome: "selected" | "failed", chosen: string, model?: string, error?: string) =>
    recordDecision("model_route", () => ({
      source: "model.roles",
      outcome,
      requestId,
      ...(error ? { error: error.slice(0, 500) } : {}),
      detail: { role, candidates, chosen, ...(model ? { model } : {}) },
    }));
  if (entry && roleSet) {
    const model = (value as string).trim();
    let profile: ModelProfile;
    try {
      profile = await resolveProfile(model, cwd);
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      const where = locationOf(role, entry);
      const failure = new ConfigurationError(where.field, remedyOf(error), where.source);
      record("failed", sourceLabel(entry), model, failure.message);
      throw failure;
    }
    record("selected", sourceLabel(entry), model);
    return { model, role: { name: role, source: sourceLabel(entry) }, profile, requestId };
  }
  if (conversationModel) {
    record("selected", "session", conversationModel);
    return { model: conversationModel, role: { name: role, source: "session" }, requestId };
  }
  record("selected", "main");
  return { model: undefined, role: { name: role, source: "main" }, requestId };
}
