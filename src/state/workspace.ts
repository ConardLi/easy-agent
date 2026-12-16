/**
 * The workspace directory of the runtime the caller works for. Defaults for
 * a missing `cwd` use it instead of the process directory, so one runtime
 * never reads another workspace's settings. Outside a runtime it is the
 * process directory.
 */
import { defineRuntimeState } from "./runtimeScope.js";

const state = defineRuntimeState("workspace", () => ({ cwd: null as string | null }));

/** Record the runtime's workspace; the bootstrap calls this first. */
export function setRuntimeWorkspace(cwd: string): void {
  state().cwd = cwd;
}

export function runtimeWorkspace(): string {
  return state().cwd ?? process.cwd();
}
