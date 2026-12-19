/**
 * What the Agent page shows and writes, built from the Agent's own data:
 * the stored spec (`harness/read`), every resolved setting with the layer it
 * came from (`runtime/harness`), and the components as that Agent has them
 * (`runtime/inventory` with `harness`).
 *
 * A switch writes one whole leaf key into the Agent's own spec: a child's
 * `tools.exclude`, `prompt.sections`, … replace its parent's, so the value
 * the Agent has now (its own or inherited) is copied and then changed.
 */

import type { HarnessLayerSource, ResolvedHarness, ResolvedHarnessValue } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";

export type HarnessTab = "prompt" | "tools" | "agents" | "extensions" | "context" | "features";

export function harnessTabs(): { id: HarnessTab; label: string }[] {
  return [
    { id: "prompt", label: t("提示词") },
    { id: "tools", label: t("工具与技能") },
    { id: "agents", label: tc("子 Agent", "plural") },
    { id: "extensions", label: t("扩展") },
    { id: "context", label: t("上下文与压缩") },
    { id: "features", label: t("功能") },
  ];
}

/** The Agent page tab that lists a kind of resource. */
export function tabOfKind(kind: SelectionKind): HarnessTab {
  switch (kind) {
    case "tools":
    case "skills":
      return "tools";
    case "agents":
      return "agents";
    case "rules":
      return "context";
    default:
      return "extensions";
  }
}

/** The Agent page tab that shows a setting of the Agent definition, by its key. */
export function tabOfKey(path: string): HarnessTab {
  const [head] = path.split(".");
  if (head === "prompt" && path !== "prompt.language") return "prompt";
  if (head === "tools" && path !== "tools.respectGitignore") return "tools";
  if (head === "context" || head === "compaction" || head === "rules") return "context";
  if (head === "hooks" || head === "mcpServers" || head === "plugins") return "extensions";
  if (head === "skills") return "tools";
  if (head === "agents") return "agents";
  return "features";
}

export const SETTINGS_FILE = "~/.easy-agent/settings.json";
export const PROMPTS_DIR = "~/.easy-agent/prompts/";

export function layerLabel(source: HarnessLayerSource): string {
  return {
    "built-in": t("内置"),
    user: t("全局设置"),
    harness: "Agent",
    project: t("项目设置"),
    local: t("本机设置"),
    environment: tc("环境变量", "source"),
    flag: t("命令行"),
    policy: t("托管策略"),
  }[source];
}

const LAYER_FILE: Partial<Record<HarnessLayerSource, string>> = {
  user: "~/.easy-agent/settings.json",
  project: ".easy-agent/settings.json",
  local: ".easy-agent/settings.local.json",
  policy: "managed-settings.json",
};

/** Labels for prompt sections and context sources; unknown names show as they are. */
export function sectionLabel(name: string): string | undefined {
  const labels: Record<string, string> = {
    identity: t("身份"),
    instructions: t("编码指令"),
    output_style: t("输出风格"),
    language: t("回复语言"),
    environment: t("环境"),
    agent_md: t("规则文件"),
    memory: t("项目记忆"),
    session_instructions: t("会话指令"),
    skills: t("技能清单"),
    agents: t("子 Agent 清单"),
    team: tc("团队", "section"),
  };
  return labels[name];
}

export function sectionHint(name: string): string | undefined {
  const hints: Record<string, string> = {
    identity: t("Agent 是谁，文件工具能碰哪些目录"),
    instructions: t("怎么改代码、怎么验证。可以换成自己的指令，留空就不发送"),
    output_style: t("当前输出风格的说明"),
    language: t("设置里的回复语言"),
    environment: t("工作目录、日期、系统和 git 快照"),
    agent_md: t("AGENTS.md 和 AGENT.md"),
    memory: t("怎么用项目记忆，以及记忆索引"),
    session_instructions: t("调用方给这个会话的额外指令"),
    skills: t("模型能调用的技能列表"),
    agents: t("模型能派出的子 Agent 列表"),
    team: t("Agent Teams 的说明，没有团队时为空"),
  };
  return hints[name];
}

export function contextLabel(name: string): { label: string; hint: string } | undefined {
  const labels: Record<string, { label: string; hint: string }> = {
    agent_md: { label: t("规则文件"), hint: t("加载 AGENTS.md 和 AGENT.md") },
    memory: { label: t("项目记忆"), hint: t("加载项目记忆的索引") },
    environment: { label: t("运行环境"), hint: t("工作目录、日期和操作系统") },
    git_status: { label: t("Git 状态"), hint: t("会话开始时的分支、改动和最近一次提交") },
    skills: { label: t("技能清单"), hint: t("把技能列表写进系统提示词") },
    agents: { label: t("子 Agent 清单"), hint: t("把子 Agent 列表写进系统提示词") },
  };
  return labels[name];
}

/** How the built-in Agents describe themselves in the Agent list and header. */
export function builtInDescription(name: string): string | undefined {
  if (name === "default") return t("内置 Agent：Easy Agent 现在的全部行为");
  if (name === "minimal") return t("内置 Agent：只带 Read、Write、Edit、Bash 和一段简短的身份提示词，适合作为定制的起点");
  return undefined;
}

/** A built-in preset's own values come from `"<name> (built-in)"`; the name, or undefined for any other detail. */
export const presetOf = (detail: string | undefined) => detail?.match(/^(.+) \(built-in\)$/)?.[1];

/** Where a value comes from, for the source tag: built in, this Agent, an Agent it extends, or a layer above. */
export function sourceText(v: Pick<ResolvedHarnessValue, "source" | "detail">, agent: string): string {
  const preset = v.source === "harness" ? presetOf(v.detail) : undefined;
  if (preset) return preset === agent ? t("内置预设") : t("继承自内置 {preset}", { preset });
  if (v.source === "harness") return v.detail === agent ? t("这个 Agent") : t("继承自 {agent}", { agent: v.detail ?? "" });
  return layerLabel(v.source);
}

/** A setting key in a settings file, e.g. `.easy-agent/settings.json 的 maxTurns`. */
const keyIn = (file: string, key: string) => t("{file} 的 {key}", { file, key });

/** What a layer above the Agent did to a value, and where, if known. */
function lockText(source: "project" | "local" | "environment" | "flag" | "policy", where: string | undefined): string {
  const vars = { where: where ?? "" };
  return {
    project: where ? t("被项目设置覆盖：{where}", vars) : t("被项目设置覆盖"),
    local: where ? t("被本机设置覆盖：{where}", vars) : t("被本机设置覆盖"),
    environment: where ? t("被环境变量覆盖：{where}", vars) : t("被环境变量覆盖"),
    flag: where ? t("被命令行覆盖：{where}", vars) : t("被命令行覆盖"),
    policy: where ? t("被托管策略收紧：{where}", vars) : t("被托管策略收紧"),
  }[source];
}

/** Layers above the Agent decide the value: the control is locked and the row says by what. */
export function lockedBy(v: Pick<ResolvedHarnessValue, "source" | "detail"> | undefined): string | undefined {
  if (!v || v.source === "built-in" || v.source === "harness" || v.source === "user") return undefined;
  const file = LAYER_FILE[v.source];
  const where = v.source === "environment" ? v.detail : file && v.detail ? keyIn(file, v.detail) : (file ?? v.detail);
  return lockText(v.source, where);
}

/** The tooltip of a source tag: the key it is stored under, or the file or variable that set it. */
export function sourceTitle(v: Pick<ResolvedHarnessValue, "source" | "detail">, path: string): string {
  if (v.source === "harness" && presetOf(v.detail)) return t("内置预设的值");
  if (v.source === "harness") return `harnesses.${v.detail}.${path}`;
  if (v.source === "built-in") return t("内置预设的值");
  const where = LAYER_FILE[v.source] ?? layerLabel(v.source);
  return lockedBy(v) ?? (v.detail ? keyIn(where, v.detail) : where);
}

export type SelectionKind = "tools" | "skills" | "agents" | "mcpServers" | "plugins" | "hooks" | "rules";

function matches(entry: string, name: string): boolean {
  if (!entry.includes("*")) return entry === name;
  return new RegExp(
    `^${entry
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  ).test(name);
}

const listAt = (resolved: ResolvedHarness, path: string) => {
  const value = resolved.values[path]?.value;
  return Array.isArray(value) ? (value as string[]) : undefined;
};

/** Why an item is off: the `exclude` list (`key`) of this Agent, an Agent it extends, or a built-in preset left it out. */
function excludedBy(v: ResolvedHarnessValue, agent: string, key: string): string {
  const preset = presetOf(v.detail);
  if (preset) return preset === agent ? t("内置预设的 {key} 去掉了它", { key }) : t("从内置 {preset} 继承的 {key} 去掉了它", { preset, key });
  return v.detail === agent ? t("这个 Agent 的 {key} 去掉了它", { key }) : t("从 {agent} 继承的 {key} 去掉了它", { agent: v.detail ?? "", key });
}

/** Why an item is off: it is not in the `include` list (`key`) the Agent has. */
function notIncludedBy(v: ResolvedHarnessValue, agent: string, key: string): string {
  const preset = presetOf(v.detail);
  if (preset) return preset === agent ? t("不在内置预设的 {key} 里", { key }) : t("不在从内置 {preset} 继承的 {key} 里", { preset, key });
  return v.detail === agent ? t("不在这个 Agent 的 {key} 里", { key }) : t("不在从 {agent} 继承的 {key} 里", { agent: v.detail ?? "", key });
}

/** Whether the Agent keeps an item by its include and exclude lists, and why not. */
export function selectionState(
  resolved: ResolvedHarness,
  kind: SelectionKind,
  name: string,
): { on: boolean; reason?: string; from?: ResolvedHarnessValue; exclusionPattern?: string } {
  const agent = resolved.name;
  const exclude = resolved.values[`${kind}.exclude`];
  if (exclude && listAt(resolved, `${kind}.exclude`)?.some((entry) => matches(entry, name))) {
    const exclusionPattern = listAt(resolved, `${kind}.exclude`)?.find((entry) => entry.includes("*") && matches(entry, name));
    return { on: false, reason: excludedBy(exclude, agent, `${kind}.exclude`), from: exclude, ...(exclusionPattern ? { exclusionPattern } : {}) };
  }
  const include = resolved.values[`${kind}.include`];
  const kept = listAt(resolved, `${kind}.include`);
  if (include && kept && !kept.some((entry) => matches(entry, name))) {
    return { on: false, reason: notIncludedBy(include, agent, `${kind}.include`), from: include };
  }
  return { on: true };
}

/** Set (or with undefined remove) one leaf key in a copy of the spec. */
export function setKey(spec: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const next = structuredClone(spec);
  const parts = path.split(".");
  let current: Record<string, unknown> = next;
  for (const part of parts.slice(0, -1)) {
    const child = current[part];
    if (!child || typeof child !== "object" || Array.isArray(child)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  if (value === undefined) delete current[last];
  else current[last] = value;
  // Drop objects the removal left empty, so the spec stays as small as the user wrote it.
  if (value === undefined && parts.length > 1 && Object.keys(current).length === 0) return setKey(next, parts.slice(0, -1).join("."), undefined);
  return next;
}

/**
 * The spec after turning items on or off: the lists the Agent has now (its
 * own or inherited) are copied and changed. With an `include` list, turning
 * an item on adds it there too.
 */
export function applySelection(
  spec: Record<string, unknown>,
  resolved: ResolvedHarness,
  kind: SelectionKind,
  changes: readonly (readonly [name: string, on: boolean])[],
): Record<string, unknown> {
  const before = { include: listAt(resolved, `${kind}.include`), exclude: listAt(resolved, `${kind}.exclude`) ?? [] };
  let include = before.include;
  let exclude = before.exclude;
  for (const [name, on] of changes) {
    if (on) {
      if (exclude.some((entry) => entry.includes("*") && matches(entry, name))) {
        throw new Error(t("排除模式覆盖了多项资源，请先调整 Agent 的 exclude 列表，避免同时启用其他资源"));
      }
      if (exclude.some((entry) => matches(entry, name))) exclude = exclude.filter((entry) => !matches(entry, name));
      if (include && !include.some((entry) => matches(entry, name))) include = [...include, name];
    } else if (include?.includes(name)) include = include.filter((entry) => entry !== name);
    // Kept by a pattern (or by having no include list): exclude it by name, which leaves the pattern's other matches alone.
    else if (!exclude.includes(name)) exclude = [...exclude, name];
  }
  let next = spec;
  if (include !== before.include) next = setKey(next, `${kind}.include`, include);
  if (exclude !== before.exclude) next = setKey(next, `${kind}.exclude`, exclude);
  return next;
}

export const toggleSelection = (spec: Record<string, unknown>, resolved: ResolvedHarness, kind: SelectionKind, name: string, on: boolean) =>
  applySelection(spec, resolved, kind, [[name, on]]);

/** Whether an inventory item is off because the Agent's include or exclude list leaves it out. */
export const offByAgent = (kind: SelectionKind, reason: string | undefined) => !!reason && new RegExp(`^(Left out by|Not in) ${kind}\\.`).test(reason);

export type SectionSetting = boolean | { text?: string; file?: string; after?: string };

/**
 * `prompt.sections` as the Agent has it, in spec form: the resolved value
 * carries the text of every referenced file next to its path, and a spec
 * entry holds one of the two.
 */
export function specSections(resolved: ResolvedHarness): Record<string, SectionSetting> {
  const value = (resolved.values["prompt.sections"]?.value ?? {}) as Record<string, SectionSetting>;
  return Object.fromEntries(
    Object.entries(value).map(([name, setting]) => {
      if (typeof setting !== "object") return [name, setting];
      const { text, file, after } = setting;
      return [name, { ...(file ? { file } : { text: text ?? "" }), ...(after ? { after } : {}) }];
    }),
  );
}

/** Turn a section on or off. On writes `true`, so an Agent it extends cannot turn it off again. */
export function toggleSection(resolved: ResolvedHarness, name: string, on: boolean): Record<string, SectionSetting> {
  const sections = specSections(resolved);
  if (on) return { ...sections, [name]: typeof sections[name] === "object" ? sections[name] : true };
  return { ...sections, [name]: false };
}

/** Prompt file a text editor writes for an Agent's identity or one of its sections. */
export const promptFileName = (agent: string, section: string) => `${agent}.${section}.md`;

/** Section names an Agent can add: lowercase, no clash with built-in names. */
export const SECTION_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Agent names (`harnesses` keys). */
export const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Short text for a value in the read-only list. */
export function formatValue(value: unknown): string {
  if (value === undefined) return t("未设置");
  if (typeof value === "boolean") return value ? t("开") : t("关");
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.length === 0 ? t("无") : value.join(", ");
  return JSON.stringify(value);
}

/** Keys shown read-only on the 其他 tab: everything a switch on the other tabs does not edit. */
export const OTHER_KEYS = [
  "model.main",
  "model.roles.background",
  "model.roles.think",
  "model.roles.classifier",
  "permissions.mode",
  "permissions.allow",
  "permissions.ask",
  "permissions.deny",
  "sandbox.enabled",
  "outputStyle",
  "prompt.language",
  "tools.respectGitignore",
  "session.checkpoints",
  "trace.level",
];
