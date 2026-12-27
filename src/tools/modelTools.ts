/** Narrow model management for the default Agent. No settings document or arbitrary credential lookup enters a tool result. */
import { currentDispatch } from "../core/sessionControl.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { credentialStore } from "../config/credentials.js";
import { captureInheritedEnvironment, registerCredentialReferences, storedCredential } from "../config/environment.js";
import { isProjectTrusted } from "../config/globalState.js";
import { catalogForService } from "../config/modelCatalog.js";
import { MODEL_PROTOCOLS, ModelProtocolSchema, type ModelProfileConfig } from "../config/modelSchema.js";
import { harnessFor } from "../harness/active.js";
import { discoverModels, probeModel, type ModelConnection } from "../services/api/modelDiscovery.js";
import { getProfileBaseURL, loadProfiles } from "../services/api/providers/profile.js";
import { loadStoredCredentials } from "../utils/loadEnv.js";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";

async function selection(cwd: string) {
  const loaded = await loadProfiles(cwd);
  const selected = (await harnessFor(cwd, { current: true })).values["model.main"];
  return {
    loaded,
    defaultModel: selected?.value || loaded.defaultModel || null,
    source: selected?.value ? selected.source : (loaded.defaultModelSource ?? "automatic"),
  };
}

export const modelInfoTool: Tool = {
  name: "ModelInfo",
  description:
    "Read the current Easy Agent session model, workspace default, source layers and settings locations. No network or changes. Use once for model questions, never search files.",
  searchHint: "Easy Agent model settings profile configuration source",
  shouldDefer: true,
  capabilities: { planModeAllowed: true },
  render: { kind: "generic" },
  isReadOnly: () => true,
  isEnabled: () => true,
  isConcurrencySafe: () => true,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async call(_, context) {
    const { loaded, defaultModel, source } = await selection(context.cwd);
    const id = context.defaultModel;
    const profile = id && Object.hasOwn(loaded.profiles, id) ? loaded.profiles[id] : undefined;
    return {
      content: JSON.stringify({
        settings: "Settings → Models. /model selects a profile for the session.",
        precedence:
          "defaults → user (~/.easy-agent/settings.json) → selected Agent → trusted project (.easy-agent/settings.json) → trusted local (.easy-agent/settings.local.json) → environment → explicit selection → policy",
        active: id ?? null,
        selection: context.modelSelection,
        model: profile?.model ?? null,
        profileSource: profile ? (loaded.provenance[profile.id]?.model ?? "environment") : null,
        workspaceDefault: defaultModel,
        defaultSource: source,
      }),
    };
  },
};

const id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{C}\s]+$/u);
const Input = z.strictObject({
  protocol: ModelProtocolSchema,
  baseURL: z.string().url(),
  model: id.optional(),
  profileId: id.optional(),
  credential: z.enum(["none", "provider", "provided"]),
  scope: z.enum(["user", "local"]).default("user"),
  makeDefault: z.boolean().default(false),
});

const cancelled: ToolResult = {
  content: "Cancelled. Do not retry, use another tool or modify settings. No model saved.",
};
const fail = (content: string): ToolResult => ({ content: content + " Stop here. No profile saved.", isError: true });

async function pickModel(ids: string[], context: ToolContext): Promise<string | undefined> {
  const more = "More models →";
  for (let start = 0; start < ids.length; start += 3) {
    if (context.abortSignal?.aborted) return;
    const page = ids.slice(start, start + 3);
    const question = `Select one model to verify (up to three billable requests). ${start + 1}–${start + page.length} of ${ids.length}`;
    const options = page.map((label) => ({ label }));
    if (start + 3 < ids.length) options.push({ label: more });
    else options.push({ label: "Cancel setup" });
    const answer = (await context.requestUserQuestion?.({ questions: [{ header: "Model", question, options }] }))
      ?.answers[question];
    if (answer !== more) return answer && page.includes(answer) ? answer : undefined;
  }
  return;
}

async function connect(raw: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const parsed = Input.safeParse(raw);
  if (!parsed.success)
    return fail("Check the URL, protocol, model and profile IDs. Use Settings → Models for advanced authentication.");
  if (!context.requestUserQuestion || context.getPermissionMode?.() === "plan")
    return fail("Interactive confirmation is required. Use Settings → Models.");
  const { cwd, abortSignal } = context;
  const { protocol, baseURL, scope, credential, makeDefault } = parsed.data;
  if (scope === "local" && !(await isProjectTrusted(cwd))) return fail("Local settings require a trusted project.");
  const connection: ModelConnection = { protocol, baseURL };
  if (credential === "none") connection.authentication = { type: "none" };
  else if (credential === "provided") {
    connection.apiKey = context.modelKeyForEndpoint?.(baseURL);
    if (!connection.apiKey) return fail("No key bound to this endpoint in this turn. Enter it in Settings → Models.");
  } else {
    const name = catalogForService(protocol, baseURL)?.envKey;
    if (!name) return fail("No provider key reference for this endpoint. Use Settings → Models.");
    connection.apiKey = "${" + name + "}";
  }
  let model = parsed.data.model;
  if (!model) {
    const list = await discoverModels(cwd, connection, abortSignal);
    if (list.status === "cancelled") return cancelled;
    if (list.status !== "ok") return fail(list.error ?? "No models listed. Ask for a model ID.");
    const choices = list.models.map((m) => m.id).filter((m) => id.safeParse(m).success);
    model = await pickModel(choices, context);
    if (!model) return cancelled;
    connection.discovery = { declared: list.models.find((m) => m.id === model)!.declared };
  }
  const { loaded, defaultModel, source } = await selection(cwd);
  const endpoint = getProfileBaseURL({ protocol, baseURL, model, id: model });
  const existing = Object.values(loaded.profiles).find(
    (p) => p.protocol === protocol && getProfileBaseURL(p) === endpoint && p.model === model,
  );
  const profileId = parsed.data.profileId ?? existing?.id ?? model;
  if (existing && existing.id === profileId && (!makeDefault || defaultModel === profileId))
    return { content: "Already configured as " + profileId + ". No change or additional checks. Stop." };
  if (existing || Object.hasOwn(loaded.profiles, profileId) || Object.hasOwn(loaded.errors ?? {}, profileId))
    return fail(
      "Profile or connection already exists. Review it in Settings → Models or use /model to switch sessions.",
    );
  // Adding a second entry would otherwise lose the implicit single-profile default.
  const keepImplicit =
    source === "automatic" && typeof defaultModel === "string" && defaultModel !== "@environment"
      ? defaultModel
      : undefined;
  if (!makeDefault && keepImplicit && scope === "user" && loaded.provenance[keepImplicit]?.model !== "user")
    return fail(
      "The current default is specific to this workspace. Choose local scope or explicitly select a user default in Settings → Models.",
    );
  const checked = await probeModel(cwd, { ...connection, model }, abortSignal);
  if (abortSignal?.aborted || [checked.chat, checked.tools, checked.forcedTools].includes("cancelled"))
    return cancelled;
  const status = "Chat " + checked.chat + ", tools " + checked.tools + ", forced tools " + checked.forcedTools + ".";
  if (checked.chat !== "ok")
    return fail(status + " " + (checked.error ?? "No text reply. Check the model and endpoint."));
  const selectionToSave = makeDefault ? profileId : keepImplicit;
  const change = makeDefault
    ? ` → ${profileId} in ${scope} settings. Higher-priority overrides still apply.`
    : keepImplicit
      ? ` will be retained explicitly in ${scope} settings.`
      : " unchanged.";
  const question = `Add ${profileId} (${protocol}, ${model} at ${endpoint}) to ${scope} settings? ${status} Default ${defaultModel ?? "automatic"} (${source})${change} This session stays on its current model.`;
  // An optional call may return text even when a forced call works. The
  // preview covers this case, but never treat it as a verified capability.
  const toolsCovered =
    checked.tools === "ok" || (checked.tools === "inconclusive" && checked.metadata.forcedTools === true);
  if (
    !context.confirmedPreview ||
    !parsed.data.model ||
    !toolsCovered ||
    checked.forcedTools !== "ok" ||
    (keepImplicit && !makeDefault)
  ) {
    const answer = await context.requestUserQuestion({
      questions: [{ header: "Save model", question, options: [{ label: "Save" }, { label: "Cancel" }] }],
    });
    if (abortSignal?.aborted || answer?.answers[question] !== "Save") return cancelled;
  }
  const profile: ModelProfileConfig = {
    protocol,
    baseURL,
    model,
    discovery: { ...connection.discovery, verified: checked.verified },
  };
  if (connection.authentication) profile.authentication = connection.authentication;
  const keyName =
    credential === "provided" ? "EASY_AGENT_KEY_" + randomUUID().replaceAll("-", "").toUpperCase() : undefined;
  if (keyName) profile.apiKey = "${" + keyName + "}";
  else if (connection.apiKey) profile.apiKey = connection.apiKey;
  const profiles = { [profileId]: profile };
  let store: ReturnType<typeof credentialStore> | undefined;
  try {
    const dispatch = currentDispatch();
    while (dispatch?.paused && !abortSignal?.aborted) await dispatch.wait(abortSignal);
    if (dispatch?.cancelled || abortSignal?.aborted) return cancelled;
    if (keyName) store = credentialStore(captureInheritedEnvironment());
    if (store && keyName) {
      await store.set(keyName, connection.apiKey!);
      registerCredentialReferences(profiles);
      await loadStoredCredentials();
      if (storedCredential(keyName) !== connection.apiKey) throw new Error("Credential unavailable");
    }
    const { saveModels } = await import("../sdk/config.js");
    while (dispatch?.paused && !abortSignal?.aborted) await dispatch.wait(abortSignal);
    abortSignal?.throwIfAborted();
    if (dispatch?.cancelled) throw new Error("Cancelled");
    await saveModels(cwd, { scope, profiles, ...(selectionToSave ? { defaultModel: selectionToSave } : {}) });
  } catch {
    if (store && keyName) {
      await store.delete(keyName).catch(() => false);
      await loadStoredCredentials();
    }
    return abortSignal?.aborted
      ? cancelled
      : fail(status + " Save failed. Check settings permissions or a conflicting profile in Settings → Models.");
  }
  const after = await selection(cwd);
  const saved = after.loaded.profiles[profileId];
  if (!saved || saved.model !== model || saved.protocol !== protocol || getProfileBaseURL(saved) !== endpoint)
    return {
      isError: true,
      content:
        status + " Settings were written but the active profile differs. Check higher-priority settings. Do not retry.",
    };
  return {
    content:
      status +
      " Saved and read back " +
      profileId +
      " in " +
      scope +
      " settings. Effective default " +
      String(after.defaultModel) +
      ". Current session unchanged. Stop.",
  };
}

export const connectModelTool: Tool = {
  name: "ConnectModel",
  permissionPreview(input, cwd) {
    const parsed = Input.safeParse(input);
    if (!parsed.success) return { summary: "Invalid model setup request." };
    const { protocol, baseURL, credential, model, profileId, scope, makeDefault } = parsed.data;
    const url = new URL(baseURL);
    url.username = url.password = url.search = url.hash = "";
    const details = [
      `${protocol} · ${url.href} · ${model ?? "list models and choose one"}`,
      `Read profile settings for ${cwd} and use ${credential === "none" ? "no credentials" : credential === "provided" ? "the supplied key for this endpoint" : "the configured provider key"}.`,
      "Verify chat, tools and forced tools with up to three billable requests.",
      model
        ? `Save ${profileId ?? model} to ${scope} settings${credential === "provided" ? " and store the key in the credential store" : ""} if chat and forced tool calls pass, even if the ordinary tool check is inconclusive. Inconclusive capabilities stay unverified.`
        : `Confirm the selected profile before saving to ${scope} settings.`,
      makeDefault
        ? "Change the default for this scope. This session stays on its current model."
        : "Keep the current default.",
    ];
    return {
      summary: details.join(" "),
      connection: { protocol, endpoint: url.href, model, profileId, credential, scope, makeDefault },
    };
  },
  description:
    "Set up one Easy Agent model when requested. Warn about up to 3 billable checks (chat, ordinary and forced tools). Omit model to list and let the user choose. Preview and ask before saving. Never supply secrets. Stop after success, refusal or cancellation.",
  searchHint: "add connect list verify provider model API settings",
  shouldDefer: true,
  capabilities: {
    writes: "any",
    alwaysAsk: true,
    network: { urlKey: "baseURL" },
    targets: { urlKey: "baseURL" },
    planModeAllowed: false,
  },
  render: { kind: "generic", summaryKey: "baseURL" },
  inputSchema: {
    type: "object",
    properties: {
      protocol: { type: "string", enum: [...MODEL_PROTOCOLS] },
      baseURL: { type: "string", description: "Exact provider API base URL." },
      credential: {
        type: "string",
        enum: ["provider", "provided", "none"],
        description:
          "provider uses a known service's configured key, provided uses an API_KEY assignment alongside the exact URL in this user turn, none requires an unauthenticated service.",
      },
      model: { type: "string" },
      profileId: { type: "string" },
      scope: { type: "string", enum: ["user", "local"] },
      makeDefault: { type: "boolean", description: "Only if explicitly requested." },
    },
    required: ["protocol", "baseURL", "credential"],
    additionalProperties: false,
  },
  isEnabled: () => true,
  isReadOnly: () => false,
  call: connect,
};
