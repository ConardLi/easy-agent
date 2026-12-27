import { isPreapprovedUrl } from "../tools/webFetch/preapproved.js";
import { findPermissionRule, type PermissionContext, type PermissionStepOutcome } from "./context.js";

/**
 * The call is decided per domain: the tool declares a network policy with a
 * URL or domain target and has no write or shell capability, so a domain rule
 * or a preapproved host cannot approve anything but the fetch. In Plan Mode
 * this holds only for tools declared safe for planning; the others go on to
 * the Plan Mode step.
 */
export function isDomainGated(context: PermissionContext): boolean {
  const { capabilities } = context;
  if (context.ruleTarget.kind !== "domain") return false;
  if (typeof capabilities.network !== "object") return false;
  if (capabilities.writes !== undefined || capabilities.exec !== undefined) return false;
  return context.mode !== "plan" || capabilities.planModeAllowed === true;
}

/**
 * Network domain-permission pipeline. Runs in EVERY mode (default / plan /
 * auto) and BEFORE the generic read-only fast-path — WebFetch is read-only but
 * must still gate per-domain rather than auto-allowing arbitrary hosts.
 *
 *   1. Domain deny rule               → deny
 *   2. Preapproved documentation host → allow (no prompt)
 *   3. Domain allow rule (session/settings) → allow
 *   4. Otherwise                      → ask (first visit to this domain)
 *
 * Rules use `WebFetch(domain:<host>)` content.
 */
export function resolveNetworkDomainDecision(context: PermissionContext): PermissionStepOutcome {
  const { tool, capabilities, targets } = context;
  const preapproved = typeof capabilities.network === "object" && capabilities.network.preapproved === true;

  const denyRule = findPermissionRule(context, "deny");
  if (denyRule) {
    return { behavior: "deny", reason: `matched ${tool.name} deny rule`, rule: denyRule };
  }
  if (preapproved && targets.url && isPreapprovedUrl(targets.url)) {
    return { behavior: "allow", reason: "preapproved documentation host" };
  }
  const allowRule = findPermissionRule(context, "allow");
  if (allowRule) {
    return { behavior: "allow", reason: `matched ${tool.name} allow rule`, rule: allowRule };
  }
  if (context.mode === "yolo") return { behavior: "allow", reason: "YOLO enabled for this session" };
  return { behavior: "ask", reason: "first fetch from this domain requires confirmation" };
}
