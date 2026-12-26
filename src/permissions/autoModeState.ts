/** Review availability belongs to one live session, never to a saved transcript. */
import { defineSessionState } from "../state/sessionScope.js";
import { harnessSetting } from "../harness/active.js";

export const CLASSIFIER_FAILURE_LIMIT = 3;

export type AutoReviewFailure =
  | "incompatible"
  | "timeout"
  | "missing_verdict"
  | "malformed_verdict"
  | "configuration"
  | "unavailable";

export interface AutoReviewStatus {
  /** The selected permission mode is reported separately. */
  status: "ready" | "degraded" | "paused" | "off";
  reason?: AutoReviewFailure;
  /** A safe explanation, never the provider's raw error or request. */
  message?: string;
  canRetry: boolean;
}

export const reviewExplanations: Record<AutoReviewFailure, string> = {
  incompatible: "The connection rejected the automatic review request.",
  timeout: "Automatic review timed out.",
  missing_verdict: "Classifier returned no structured verdict.",
  malformed_verdict: "Classifier verdict was malformed.",
  configuration: "Check the classifier model and credentials.",
  unavailable: "Classifier API call failed.",
};

type Listener = (review: AutoReviewStatus) => void;

const state = defineSessionState("autoModeState", () => ({
  failures: 0,
  reason: undefined as AutoReviewFailure | undefined,
  model: undefined as string | undefined,
  generation: 0,
  listeners: new Set<Listener>(),
}));

export function isAutoModeCircuitBroken(): boolean {
  return state().failures >= CLASSIFIER_FAILURE_LIMIT;
}

export function getAutoReviewStatus(): AutoReviewStatus {
  if (!harnessSetting<boolean>("features.autoModeClassifier")) {
    return { status: "off", message: "Auto Mode classifier is off for this Agent", canRetry: false };
  }
  const { reason } = state();
  if (!reason) return { status: "ready", canRetry: false };
  return {
    status: isAutoModeCircuitBroken() ? "paused" : "degraded",
    reason,
    message: reviewExplanations[reason],
    canRetry: true,
  };
}

export function subscribeAutoReview(listener: Listener): () => void {
  const { listeners } = state();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of state().listeners) listener(getAutoReviewStatus());
}

/** Discard late replies on a profile switch or explicit retry. */
export function reviewGeneration(model?: string): number {
  const current = state();
  const selected =
    harnessSetting<string | undefined>("model.roles.classifier") ?? model ?? harnessSetting<string>("model.main");
  if (current.model !== undefined && current.model !== selected) resetAutoModeState();
  current.model = selected;
  return current.generation;
}

export function isCurrentReview(generation: number): boolean {
  return state().generation === generation;
}

export function recordClassifierFailure(reason: AutoReviewFailure = "unavailable"): void {
  const current = state();
  const previous = current.reason;
  const paused = isAutoModeCircuitBroken();
  current.reason = reason;
  current.failures =
    reason === "incompatible" || reason === "configuration" ? CLASSIFIER_FAILURE_LIMIT : current.failures + 1;
  if (previous !== reason || paused !== isAutoModeCircuitBroken()) changed();
}

/** A valid ask or deny is a successful review too. */
export function recordClassifierSuccess(): void {
  if (isAutoModeCircuitBroken()) return;
  const current = state();
  const notify = current.reason !== undefined;
  current.reason = undefined;
  current.failures = 0;
  if (notify) changed();
}

export function resetAutoModeState(): void {
  const current = state();
  const notify = current.reason !== undefined;
  current.model = undefined;
  current.reason = undefined;
  current.failures = 0;
  current.generation++;
  if (notify) changed();
}
