import { isPreapprovedUrl } from "../tools/webFetch/preapproved.js";
import { matchesAnyRule } from "./rules.js";
import type {
  PermissionCheckParams,
  PermissionRequest,
  PermissionResponse,
  PermissionRuleSet,
  PermissionSettings,
} from "./types.js";

/**
 * WebFetch domain-permission pipeline. Runs in EVERY mode (default / plan /
 * auto) and BEFORE the generic read-only fast-path — WebFetch is read-only but
 * must still gate per-domain rather than auto-allowing arbitrary hosts.
 *
 *   1. Preapproved documentation host → allow (no prompt)
 *   2. Domain deny rule               → deny
 *   3. Domain allow rule (session/settings) → allow
 *   4. Otherwise                      → ask (first visit to this domain)
 *
 * Rules use `WebFetch(domain:<host>)` content.
 */
export function resolveWebFetchDecision(
  params: PermissionCheckParams,
  request: PermissionRequest,
  settings: PermissionSettings,
  sessionRules: PermissionRuleSet,
): PermissionResponse {
  const url = typeof params.input.url === "string" ? params.input.url : "";

  if (url && isPreapprovedUrl(url)) {
    return { behavior: "allow", reason: "preapproved documentation host", request };
  }
  if (
    matchesAnyRule(sessionRules.deny, "WebFetch", params.input) ||
    matchesAnyRule(settings.deny, "WebFetch", params.input)
  ) {
    return { behavior: "deny", reason: "matched WebFetch deny rule", request };
  }
  if (
    matchesAnyRule(sessionRules.allow, "WebFetch", params.input) ||
    matchesAnyRule(settings.allow, "WebFetch", params.input)
  ) {
    return { behavior: "allow", reason: "matched WebFetch allow rule", request };
  }
  return { behavior: "ask", reason: "first fetch from this domain requires confirmation", request };
}
