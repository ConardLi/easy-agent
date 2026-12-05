/** Presentation-only helpers. No runtime registry, filesystem, or permission imports. */
import type { ToolRenderMetadata } from "../tools/capabilities.js";
export type { ToolRenderMetadata, ToolRenderKind } from "../tools/capabilities.js";

/** Best-effort object preview while input JSON streams. Never used for execution. */
export function toolInputPreview(text: string): Record<string, unknown> | undefined {
  const parse = (value: string) => {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const complete = parse(text);
  if (complete) return complete;
  const closers: string[] = [];
  const cuts: { at: number; close: string }[] = [];
  let quoted = false;
  let escaped = false;
  const closing = () => [...closers].reverse().join("");
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") {
      closers.push(char === "{" ? "}" : "]");
      cuts.push({ at: i + 1, close: closing() });
    } else if (char === "}" || char === "]") closers.pop();
    else if (char === ",") cuts.push({ at: i, close: closing() });
  }
  const body = (escaped ? text.slice(0, -1) : text).replace(/\\u[0-9a-fA-F]{0,3}$/, "");
  const partial = parse(body + (quoted ? '"' : "") + closing());
  if (partial) return partial;
  for (let i = cuts.length - 1; i >= 0; i--) {
    const cut = cuts[i]!;
    const value = parse(text.slice(0, cut.at) + cut.close);
    if (value) return value;
  }
  return undefined;
}

/**
 * Select an existing view and map its primary input from the declared summary
 * field. Missing metadata supports older sessions; unrecognized kinds always
 * use the generic view. This has no effect on execution or authorization.
 */
export function toolDisplay(
  name: string,
  input: Record<string, unknown> = {},
  render?: ToolRenderMetadata,
): { name: string; input: Record<string, unknown>; custom: boolean } {
  if (!render) return { name, input, custom: false };
  const summary = render.summaryKey ? input[render.summaryKey] : undefined;
  let view: string;
  let key: string | undefined;
  switch (render.kind) {
    case "terminal":
      view = name === "PowerShell" ? "PowerShell" : "Bash";
      key = "command";
      break;
    case "diff":
      view =
        name === "Write" || "content" in input
          ? "Write"
          : name === "MultiEdit" || "edits" in input
            ? "MultiEdit"
            : "Edit";
      key = "file_path";
      break;
    case "read":
      view = name === "ReadMcpResource" || name === "LSP" ? name : "Read";
      key = "file_path";
      break;
    case "search":
      view = name === "Glob" || name === "ToolSearch" ? name : "Grep";
      key = "pattern";
      break;
    case "web":
      view = name === "WebSearch" || render.summaryKey === "query" ? "WebSearch" : "WebFetch";
      key = view === "WebSearch" ? "query" : "url";
      break;
    case "subagent":
      view = "Agent";
      key = "description";
      break;
    case "question":
      view = "AskUserQuestion";
      break;
    case "generic":
      // These built-ins already have generic UI with specialized text only.
      view =
        ["TodoWrite", "Skill", "ListMcpResources", "MemoryWrite"].includes(name) || name.startsWith("mcp__")
          ? name
          : "";
      break;
    default:
      view = "";
  }
  return {
    name: view,
    input: key && summary !== undefined ? { ...input, [key]: summary } : input,
    custom: view !== name,
  };
}
