import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Copy,
  FileText,
  Info,
  Lock,
  MoreHorizontal,
  PenLine,
  Plus,
  RefreshCw,
  RotateCcw,
  SquarePen,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { HarnessSummary, McpServerInventoryItem, ResolvedHarnessValue } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";
import {
  Button,
  cn,
  IconButton,
  LabelledBy,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Segmented,
  Switch,
  Tooltip,
} from "../../design/primitives";
import { newSession } from "../../state/actions";
import { type AgentData, exportAgent, restartStaleAgents, setProjectDefault, useAgents, writeSpec } from "../../state/agents";
import { type CustomizeTab, loadInventory, useCustomize } from "../../state/customize";
import { useSessions } from "../../state/sessions";
import { useActiveWorkspace } from "../../state/workspaces";
import { builtinTools, reasonText, TOOL_GROUPS, toolGroupLabel, unavailableReason } from "../customize/model";
import { NumberInput } from "../settings/controls";
import type { AgentDialog } from "./AgentDialogs";
import {
  builtInDescription,
  contextLabel,
  formatValue,
  harnessTabs,
  lockedBy,
  OTHER_KEYS,
  PROMPTS_DIR,
  sectionHint,
  sectionLabel,
  type SelectionKind,
  selectionState,
  presetOf,
  SETTINGS_FILE,
  setKey,
  sourceText,
  sourceTitle,
  specSections,
  toggleSection,
  toggleSelection,
} from "./model";

/** Where a value comes from: built in, this Agent, an Agent it extends, or a layer above it. */
function SourceTag({ v, agent, path }: { v: Pick<ResolvedHarnessValue, "source" | "detail">; agent: string; path: string }) {
  const locked = lockedBy(v);
  // A built-in preset's own values look like the built-in defaults.
  const preset = v.source === "harness" && presetOf(v.detail) !== undefined;
  return (
    <Tooltip content={sourceTitle(v, path)}>
      <span
        data-source={v.source}
        className={cn(
          "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium",
          (v.source === "built-in" || preset) && "text-fg-4",
          v.source === "harness" && !preset && v.detail === agent && "bg-accent-soft text-accent",
          v.source === "harness" && !preset && v.detail !== agent && "bg-info/10 text-info",
          v.source === "user" && "bg-info/10 text-info",
          locked && v.source === "policy" && "bg-danger/10 text-danger",
          locked && v.source !== "policy" && "bg-warning/12 text-warning",
        )}
      >
        {locked && <Lock className="size-2.5" />}
        {sourceText(v, agent)}
      </span>
    </Tooltip>
  );
}

function Row({
  title,
  name,
  hint,
  tag,
  reason,
  locked,
  children,
  dimmed,
  testId,
}: {
  title: ReactNode;
  name?: string;
  hint?: ReactNode;
  tag?: ReactNode;
  reason?: string;
  locked?: string;
  children?: ReactNode;
  dimmed?: boolean;
  testId?: string;
}) {
  const titleId = useId();
  return (
    <div
      data-row={testId}
      tabIndex={-1}
      className="group/row flex items-center justify-between gap-6 border-b border-line py-3 last:border-b-0 focus:outline-accent focus:outline-offset-4"
    >
      <div className={cn("min-w-0", dimmed && "opacity-60")}>
        <div className="flex items-center gap-2">
          <span id={titleId} className="text-[13.5px] font-medium text-fg">
            {title}
          </span>
          {name && <span className="font-mono text-[11px] text-fg-3">{name}</span>}
          {tag}
        </div>
        {hint && <div className="mt-0.5 text-[12.5px] leading-[1.55] text-fg-3">{hint}</div>}
        {reason && <div className="mt-0.5 text-[12px] text-fg-3">{reason}</div>}
        {locked && (
          <div className="mt-1 flex items-center gap-1 text-[12px] text-warning">
            <Lock className="size-3" />
            {locked}
          </div>
        )}
      </div>
      {children && (
        <div className={cn("shrink-0", locked && "pointer-events-none opacity-45")} aria-disabled={locked ? true : undefined}>
          <LabelledBy.Provider value={titleId}>{children}</LabelledBy.Provider>
        </div>
      )}
    </div>
  );
}

function Group({ title, description, action, children }: { title: string; description?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-7">
      <div className="mb-2 flex items-end gap-2 px-1">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-fg">{title}</h3>
          {description && <p className="mt-0.5 text-[12px] leading-[1.55] text-fg-3">{description}</p>}
        </div>
        {action}
      </div>
      <div className="rounded-xl border border-line bg-canvas px-4">{children}</div>
    </section>
  );
}

/** Opens a page of the resource library, where resources are installed and connected. */
function LibraryLink({ tab, label }: { tab: CustomizeTab; label: string }) {
  return (
    <button
      type="button"
      onClick={() => useCustomize.getState().openCustomize(tab)}
      className="inline-flex shrink-0 items-center gap-1 text-[12px] text-fg-3 transition-colors hover:text-fg"
    >
      {label}
      <ArrowUpRight className="size-3.5" />
    </button>
  );
}

/**
 * A server's connection as the workspace's running Agent has it. The library
 * owns connections, so this only shows the state and opens the server there.
 */
function McpStatusLink({ server }: { server: McpServerInventoryItem }) {
  const workspaceId = useActiveWorkspace()?.id;
  const live = useCustomize((s) => (workspaceId ? s.inventories[workspaceId]?.mcpServers.find((m) => m.name === server.name) : undefined));
  const status = (live ?? server).status;
  const label =
    status === "connected"
      ? t("已连接")
      : status === "failed"
        ? t("连接失败")
        : status === "pending"
          ? t("连接中")
          : status === "awaiting_approval"
            ? t("等待批准")
            : t("未启动");
  return (
    <Tooltip content={t("在资源库查看连接状态和日志")}>
      <button
        type="button"
        aria-label={t("在资源库查看 {name} 的连接：{status}", { name: server.name, status: label })}
        onClick={() => useCustomize.getState().openCustomize("mcp", server.name)}
        className="inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-[11.5px] text-fg-3 transition-colors hover:bg-surface-2 hover:text-fg"
      >
        <span
          className={cn(
            "size-1.5 rounded-full",
            status === "connected"
              ? "bg-success"
              : status === "failed"
                ? "bg-danger"
                : status === "pending" || status === "awaiting_approval"
                  ? "bg-warning"
                  : "bg-fg-4",
          )}
        />
        {label}
      </button>
    </Tooltip>
  );
}

/** A number written when the field loses focus, not on every keystroke. */
function DraftNumber({ value, onCommit, suffix, scale = 1 }: { value: number; onCommit: (v: number) => void; suffix: string; scale?: number }) {
  const shown = Math.round(value * scale);
  const [draft, setDraft] = useState(shown);
  const [seen, setSeen] = useState(shown);
  if (seen !== shown) {
    setSeen(shown);
    setDraft(shown);
  }
  return <NumberInput value={draft} min={1} suffix={suffix} onChange={setDraft} onBlur={() => draft !== shown && onCommit(draft / scale)} />;
}

const NO_AGENTS: string[] = [];

export function HarnessView({ summary, data, onDialog }: { summary: HarnessSummary; data: AgentData; onDialog: (d: AgentDialog) => void }) {
  const tab = useAgents((s) => s.tab);
  const focusRow = useAgents((s) => s.focusRow);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusRow) return;
    const row = [...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find((el) => el.dataset.row === focusRow);
    if (row) {
      row.scrollIntoView({ block: "center" });
      row.focus({ preventScroll: true });
    }
  }, [focusRow, tab, summary.name, data.inventory]);
  const openAgents = useAgents((s) => s.openAgents);
  const workspace = useActiveWorkspace();
  // MCP rows show the connection of the workspace's running Agent, which the library reads.
  useEffect(() => {
    if (tab === "extensions" && workspace) void loadInventory(workspace.id);
  }, [tab, workspace]);
  const stale = useAgents((s) => (workspace ? s.staleMcp[workspace.id] : undefined)) ?? NO_AGENTS;
  const setDraft = useSessions((s) => s.setDraft);
  const { resolved, inventory } = data;
  const name = summary.name;
  const broken = summary.errors.length > 0 || !inventory;
  const v = (path: string): ResolvedHarnessValue => resolved.values[path] ?? { source: "built-in", applied: true, contributions: [], ignored: [] };

  const write = (path: string, value: unknown) =>
    void writeSpec(name, (spec) => setKey(spec, path, value), { message: t("已写入 {key}", { key: `harnesses.${name}.${path}` }) });
  const select = (kind: SelectionKind, item: string, on: boolean) =>
    void writeSpec(name, (spec, current) => toggleSelection(spec, current.resolved, kind, item, on), {
      mcp: kind === "mcpServers" || kind === "plugins",
      message: t("已写入 {key}", { key: `harnesses.${name}.${kind}` }),
    });

  const chain = [...resolved.chain].reverse();
  if (name !== "default" && !chain.includes("default")) chain.push("default");
  if (!chain.includes(name)) chain.unshift(name);

  const tools = (inventory?.tools ?? []).filter((tool) => !tool.mcpServer);
  const skills = [...new Map((inventory?.skills ?? []).map((s) => [s.name, s])).values()];
  const subAgents = inventory?.agents ?? [];
  const servers = inventory?.mcpServers ?? [];
  const count = (kind: SelectionKind, names: string[]) => `${names.filter((n) => selectionState(resolved, kind, n).on).length}/${names.length}`;
  const counts: Partial<Record<string, string>> = inventory
    ? {
        tools: count(
          "tools",
          tools.map((tool) => tool.name),
        ),
        agents: count(
          "agents",
          subAgents.map((a) => a.name),
        ),
      }
    : {};

  const selectionRow = (
    kind: SelectionKind,
    item: { name: string; selectionKey?: string; description: string; enabled: boolean; reason?: string },
    extra?: ReactNode,
    unavailable?: string,
    /** Shown before the switch, e.g. a server's connection status. */
    trailing?: ReactNode,
  ) => {
    const selectionKey = item.selectionKey ?? item.name;
    const st = selectionState(resolved, kind, selectionKey);
    const off = unavailable ?? (st.on && !item.enabled ? reasonText(item.reason) : undefined);
    return (
      <Row
        key={`${kind}:${selectionKey}`}
        testId={`${kind}:${selectionKey}`}
        title={<span className="font-mono text-[13px]">{item.name}</span>}
        hint={item.description}
        tag={
          st.from ? <SourceTag v={st.from} agent={name} path={`${kind}.${st.from === resolved.values[`${kind}.include`] ? "include" : "exclude"}`} /> : extra
        }
        reason={st.on ? off : st.reason}
        dimmed={!st.on || !!unavailable}
      >
        <span className="flex items-center gap-3">
          {trailing}
          {unavailable && st.on ? (
            <span className="text-[12px] text-fg-4">{t("不可用")}</span>
          ) : (
            <Switch checked={st.on} onChange={(on) => select(kind, selectionKey, on)} />
          )}
        </span>
      </Row>
    );
  };

  const boolRow = (path: string, title: string, hint: string) => {
    const value = v(path);
    return (
      <Row key={path} testId={path} title={title} name={path} hint={hint} tag={<SourceTag v={value} agent={name} path={path} />} locked={lockedBy(value)}>
        <Switch checked={value.value !== false} onChange={(on) => write(path, on)} />
      </Row>
    );
  };
  const numberRow = (path: string, title: string, hint: string, suffix: string, scale = 1) => {
    const value = v(path);
    return (
      <Row key={path} testId={path} title={title} name={path} hint={hint} tag={<SourceTag v={value} agent={name} path={path} />} locked={lockedBy(value)}>
        {typeof value.value === "number" || value.value === undefined ? (
          <DraftNumber
            value={(value.value as number | undefined) ?? 0}
            scale={scale}
            suffix={suffix}
            onCommit={(n) => write(path, scale === 1 ? Math.round(n) : n)}
          />
        ) : null}
      </Row>
    );
  };
  const choiceRow = <T extends string>(path: string, title: string, hint: string, options: { value: T; label: string }[]) => {
    const value = v(path);
    return (
      <Row key={path} testId={path} title={title} name={path} hint={hint} tag={<SourceTag v={value} agent={name} path={path} />} locked={lockedBy(value)}>
        <Segmented value={value.value as T} options={options} onChange={(x) => write(path, x)} />
      </Row>
    );
  };

  const identity = inventory?.promptSections.find((s) => s.name === "identity");
  const identityValue = v("prompt.identity");
  const instructions = inventory?.promptSections.find((s) => s.name === "instructions");
  const instructionsValue = v("prompt.instructions");
  const sections = specSections(resolved);
  const dynamic = (inventory?.promptSections ?? []).filter((s) => s.block === "dynamic");

  return (
    <div ref={root} className="scroll-thin h-full overflow-y-auto" data-harness={name}>
      <div className="mx-auto max-w-[880px] px-8 pb-16 pt-7">
        <div className="mb-5 flex items-start gap-4">
          <span
            className={cn(
              "flex size-11 shrink-0 items-center justify-center rounded-[13px] border border-line bg-surface [&_svg]:size-5",
              broken ? "text-danger" : "text-accent",
            )}
          >
            <Bot />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-[20px] font-semibold tracking-[-0.02em] text-fg">
              {name}
              {summary.projectDefault && (
                <span className="inline-flex items-center gap-1 rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium tracking-normal text-accent">
                  <Star className="size-3 fill-current" />
                  {t("项目默认")}
                </span>
              )}
            </h2>
            <p className="mt-1 max-w-[620px] text-[13px] leading-[1.6] text-fg-2">{builtInDescription(name) ?? summary.description ?? t("没有描述")}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-3">
              <span>{t("继承链")}</span>
              {/* null: the built-in preset every chain ends in. */}
              {[...chain, null].map((n, i) => (
                <span key={n ?? "(built-in)"} className="flex items-center gap-1.5">
                  {i > 0 && <span className="text-fg-4">→</span>}
                  <button
                    type="button"
                    disabled={n === null || n === name}
                    onClick={() => n !== null && openAgents(n)}
                    className={cn("font-mono", n !== null && n !== name && "hover:text-fg hover:underline")}
                  >
                    {n ?? t("内置预设")}
                  </button>
                </span>
              ))}
              {summary.dependents.length > 0 && <span className="ml-2">{t("被 {names} 继承", { names: summary.dependents.join(t("、")) })}</span>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-1">
            <Button
              variant="primary"
              disabled={broken}
              onClick={() => {
                useAgents.getState().closeAgents();
                newSession();
                setDraft({ agent: summary.projectDefault ? undefined : name });
              }}
            >
              <SquarePen />
              {t("用它新建会话")}
            </Button>
            {!summary.projectDefault && (
              <Button variant="outline" disabled={broken} onClick={() => void setProjectDefault(name)}>
                <Star />
                {t("设为项目默认")}
              </Button>
            )}
            <Menu>
              <MenuTrigger asChild>
                <IconButton size="lg" aria-label={t("更多操作")}>
                  <MoreHorizontal />
                </IconButton>
              </MenuTrigger>
              <MenuContent align="end" className="w-[220px]">
                <MenuItem icon={<Copy />} onSelect={() => onDialog({ kind: "copy", from: name })}>
                  {t("复制")}
                </MenuItem>
                {!summary.builtIn && (
                  <MenuItem icon={<PenLine />} onSelect={() => onDialog({ kind: "rename", name })}>
                    {t("改名")}
                  </MenuItem>
                )}
                <MenuItem icon={<Upload />} onSelect={() => void exportAgent(name)}>
                  {t("导出")}
                </MenuItem>
                <MenuSeparator />
                {summary.builtIn ? (
                  <MenuItem icon={<RotateCcw />} danger onSelect={() => onDialog({ kind: "reset", name })}>
                    {t("恢复默认")}
                  </MenuItem>
                ) : (
                  <MenuItem icon={<Trash2 />} danger onSelect={() => onDialog({ kind: "delete", name })}>
                    {t("删除")}
                  </MenuItem>
                )}
              </MenuContent>
            </Menu>
          </div>
        </div>

        {broken && (
          <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/[0.06] px-3.5 py-3 text-[12.5px] text-fg-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
            <div>
              <div className="font-medium text-fg">{t("这个 Agent 解析不了，不能用来新建会话")}</div>
              <div className="mt-0.5">
                {t("{errors}。改它的 extends，或者在 {file} 里修好。", { errors: summary.errors.join(t("；")), file: SETTINGS_FILE })}
              </div>
            </div>
          </div>
        )}
        {summary.builtIn && (
          <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-line bg-surface/60 px-3.5 py-3 text-[12.5px] leading-[1.6] text-fg-2">
            <Info className="mt-0.5 size-4 shrink-0 text-fg-3" />
            <div>
              {t("改 {name} 只记下和内置预设不一样的地方，存在 harnesses.{name} 里。内置预设升级后，没改过的项会自动跟着变；「恢复默认」会删掉这些改动。", {
                name,
              })}
            </div>
          </div>
        )}

        {/* Longer labels, as in English, wrap onto a second row instead of widening the page. */}
        <div className="mb-6 flex flex-wrap gap-x-1 border-b border-line" role="tablist">
          {harnessTabs().map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => openAgents(name, item.id)}
              className={cn(
                "relative -mb-px flex h-9 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 text-[13px] font-medium transition-colors",
                tab === item.id ? "border-accent text-fg" : "border-transparent text-fg-3 hover:text-fg-2",
              )}
            >
              {item.label}
              {counts[item.id] && <span className="tabular text-[11px] font-normal text-fg-3">{counts[item.id]}</span>}
            </button>
          ))}
        </div>

        {broken ? null : tab === "prompt" ? (
          <>
            <Group title={t("身份")} description={t("系统提示词最前面的一段，说明 Agent 是谁。改过的文字写进 prompts/ 目录下的文件。")}>
              <div className="py-3.5 focus:outline-accent focus:outline-offset-4" data-row="prompt.identity" tabIndex={-1}>
                <div className="mb-2 flex items-center gap-2">
                  <SourceTag v={identityValue} agent={name} path="prompt.identity" />
                  {identity?.file && (
                    <span className="truncate font-mono text-[11px] text-fg-3">
                      {identity.file.replace(/^.*[\\/]\.easy-agent[\\/]/, "~/.easy-agent/").replace(/\\/g, "/")}
                    </span>
                  )}
                  <span className="flex-1" />
                  {identityValue.source === "harness" && identityValue.detail === name && (
                    <Button size="sm" variant="ghost" onClick={() => write("prompt.identity", undefined)}>
                      <RotateCcw />
                      {summary.builtIn ? t("用内置的") : t("用继承的")}
                    </Button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => onDialog({ kind: "prompt", agent: name, section: "identity" })}>
                    <PenLine />
                    {t("编辑")}
                  </Button>
                </div>
                <p className="line-clamp-3 whitespace-pre-wrap rounded-lg bg-surface px-3 py-2.5 text-[12.5px] leading-[1.6] text-fg-2">
                  {identity?.text || <span className="text-fg-4">{t("（空：不发送身份段）")}</span>}
                </p>
              </div>
            </Group>
            <Group
              title={t("提示词段")}
              description={t("身份之后的各段，按顺序拼进系统提示词。关掉的段不发送。")}
              action={
                <Button size="sm" variant="ghost" onClick={() => onDialog({ kind: "prompt", agent: name, section: null })}>
                  <Plus />
                  {t("添加提示词段")}
                </Button>
              }
            >
              <Row
                testId="prompt.instructions"
                title={t("编码指令")}
                name="instructions"
                hint={
                  instructionsValue.value === undefined ? (
                    sectionHint("instructions")
                  ) : instructions?.text ? (
                    <span className="line-clamp-1">{t("改成：{text}", { text: instructions.text })}</span>
                  ) : (
                    t("（空：不发送编码指令）")
                  )
                }
                tag={<SourceTag v={instructionsValue} agent={name} path="prompt.instructions" />}
                reason={instructions?.enabled === false && instructionsValue.value === undefined ? reasonText(instructions.reason) : undefined}
                dimmed={instructions?.enabled === false}
              >
                <div className="flex items-center gap-1">
                  {instructionsValue.source === "harness" && instructionsValue.detail === name && (
                    <Tooltip content={summary.builtIn ? t("用内置的编码指令") : t("用继承的编码指令")}>
                      <IconButton size="sm" onClick={() => write("prompt.instructions", undefined)} aria-label={t("恢复编码指令")}>
                        <RotateCcw />
                      </IconButton>
                    </Tooltip>
                  )}
                  <Tooltip content={t("改这一段的文字")}>
                    <IconButton
                      size="sm"
                      onClick={() => onDialog({ kind: "prompt", agent: name, section: "instructions" })}
                      aria-label={t("编辑 {name}", { name: "instructions" })}
                    >
                      <PenLine />
                    </IconButton>
                  </Tooltip>
                </div>
              </Row>
              {dynamic.map((section) => {
                const added = section.source !== "built-in";
                const setting = sections[section.name];
                const replaced = !added && section.text !== undefined;
                const value = v("prompt.sections");
                if (added) {
                  return (
                    <Row
                      key={section.name}
                      testId={`prompt_section:${section.name}`}
                      title={<span className="font-mono text-[13px]">{section.name}</span>}
                      hint={<span className="line-clamp-1">{section.text}</span>}
                      tag={
                        <span className="rounded-[5px] bg-accent-soft px-1.5 text-[10.5px] font-medium leading-[18px] text-accent">
                          {section.after ? t("新加的段 · 在 {section} 后面", { section: section.after }) : t("新加的段")}
                        </span>
                      }
                    >
                      <div className="flex items-center gap-1">
                        <IconButton
                          size="sm"
                          onClick={() => onDialog({ kind: "prompt", agent: name, section: section.name })}
                          aria-label={t("编辑 {name}", { name: section.name })}
                        >
                          <FileText />
                        </IconButton>
                        <IconButton
                          size="sm"
                          onClick={() => {
                            const { [section.name]: _, ...rest } = sections;
                            write("prompt.sections", rest);
                          }}
                          aria-label={t("删除 {name}", { name: section.name })}
                        >
                          <X />
                        </IconButton>
                      </div>
                    </Row>
                  );
                }
                return (
                  <Row
                    key={section.name}
                    testId={`prompt_section:${section.name}`}
                    title={sectionLabel(section.name) ?? section.name}
                    name={section.name}
                    hint={
                      replaced ? (
                        <span className="line-clamp-1">{t("改成：{text}", { text: section.text ?? "" })}</span>
                      ) : (
                        (sectionHint(section.name) ?? section.description)
                      )
                    }
                    tag={setting !== undefined ? <SourceTag v={value} agent={name} path="prompt.sections" /> : undefined}
                    reason={section.enabled ? undefined : setting === false ? undefined : reasonText(section.reason)}
                    dimmed={!section.enabled}
                  >
                    <div className="flex items-center gap-2">
                      <Tooltip content={t("改这一段的文字")}>
                        <IconButton
                          size="sm"
                          onClick={() => onDialog({ kind: "prompt", agent: name, section: section.name })}
                          aria-label={t("编辑 {name}", { name: section.name })}
                        >
                          <PenLine />
                        </IconButton>
                      </Tooltip>
                      <Switch
                        checked={setting !== false}
                        onChange={(on) => write("prompt.sections", toggleSection(resolved, section.name, on))}
                        label={t("启用 {name}", { name: section.name })}
                      />
                    </div>
                  </Row>
                );
              })}
            </Group>
            <p className="px-1 text-[11.5px] text-fg-3">
              {t("提示词文件放在 {dir}，也可以直接用编辑器改 Markdown，下一次请求就会用上。", { dir: PROMPTS_DIR })}
            </p>
          </>
        ) : tab === "tools" ? (
          <>
            {TOOL_GROUPS.map((group) => {
              const items = tools.filter((tool) => (builtinTools()[tool.name]?.group ?? "extensions") === group);
              if (items.length === 0) return null;
              return (
                <Group key={group} title={toolGroupLabel(group)}>
                  {items.map((tool) => {
                    const st = selectionState(resolved, "tools", tool.name);
                    return selectionRow(
                      "tools",
                      { ...tool, description: builtinTools()[tool.name]?.description ?? tool.description },
                      undefined,
                      st.on && !tool.enabled ? unavailableReason(tool.name) : undefined,
                    );
                  })}
                </Group>
              );
            })}
            <Group title={t("网络搜索")} description={t("未设置时按当前连接的能力选择；API 搜索使用所选 profile 的 API Key。")}>
              <Row
                testId="tools.webSearchBackend"
                title={t("后端")}
                name="tools.webSearchBackend"
                hint={t("API 搜索要求 Anthropic 端点支持；Bing 不需要另一个 API Key")}
                tag={<SourceTag v={v("tools.webSearchBackend")} agent={name} path="tools.webSearchBackend" />}
                locked={lockedBy(v("tools.webSearchBackend"))}
              >
                <Segmented
                  value={(v("tools.webSearchBackend").value as string | undefined) ?? "auto"}
                  onChange={(x) => write("tools.webSearchBackend", x === "auto" ? undefined : x)}
                  options={[
                    { value: "auto", label: t("自动") },
                    { value: "api", label: t("搜索 API") },
                    { value: "bing", label: "Bing" },
                  ]}
                />
              </Row>
            </Group>
            <Group
              title={t("技能")}
              description={t("关掉的技能不进技能清单，模型和 /名称 都调用不了。")}
              action={<LibraryLink tab="skills" label={t("在资源库安装或删除")} />}
            >
              {skills.length === 0 ? <p className="py-4 text-[12.5px] text-fg-3">{t("还没有技能")}</p> : skills.map((s) => selectionRow("skills", s))}
            </Group>
            <p className="px-1 text-[11.5px] text-fg-3">{t("MCP 服务器的工具在「扩展」里按服务器开关。关掉的工具模型看不到，也调用不了。")}</p>
          </>
        ) : tab === "agents" ? (
          <Group title={tc("子 Agent", "plural")} description={t("Agent 工具能派出的子 Agent。子 Agent 能用的工具不会超过这个 Agent。")}>
            {subAgents.map((a) => selectionRow("agents", a))}
          </Group>
        ) : tab === "extensions" ? (
          <>
            {stale.length > 0 && (
              <div className="mb-4 flex items-center gap-2.5 rounded-xl border border-warning/30 bg-warning/[0.07] px-3.5 py-2.5 text-[12.5px] text-fg-2">
                <AlertTriangle className="size-4 shrink-0 text-warning" />
                <span className="flex-1">
                  {t("{names} 的进程还在用改之前的 MCP 设置，重启后生效。重启会打断正在进行的回合。", { names: stale.join(t("、")) })}
                </span>
                <Button size="sm" variant="outline" onClick={() => void restartStaleAgents()}>
                  <RefreshCw />
                  {t("重启这些进程")}
                </Button>
              </div>
            )}
            <Group
              title={t("MCP 服务器")}
              description={t("关掉的服务器不会启动，它的工具也不会出现。改动在这个 Agent 的进程重启后生效。")}
              action={<LibraryLink tab="mcp" label={t("在资源库添加或重连")} />}
            >
              {servers.length === 0 ? (
                <p className="py-4 text-[12.5px] text-fg-3">{t("还没有配置 MCP 服务器")}</p>
              ) : (
                servers.map((m) =>
                  selectionRow("mcpServers", { ...m, description: m.command ?? m.url ?? m.transport }, undefined, undefined, <McpStatusLink server={m} />),
                )
              )}
            </Group>
            <Group
              title={t("插件")}
              description={t("选择整个插件及其技能、命令、子 Agent、Hook、MCP 和 LSP。服务器改动重启进程后生效。")}
              action={<LibraryLink tab="plugins" label={t("在资源库安装或更新")} />}
            >
              {(inventory?.plugins ?? []).length === 0 ? (
                <p className="py-4 text-[12.5px] text-fg-3">{t("还没有安装插件")}</p>
              ) : (
                (inventory?.plugins ?? []).map((p) =>
                  selectionRow("plugins", { ...p, selectionKey: p.pluginId, description: p.description ?? p.pluginId ?? p.name }),
                )
              )}
            </Group>
            <Group title="Hooks" description={t("从资源库选择命令。全局停用和工作区信任限制仍然生效，托管策略的 Hook 不能移除。")}>
              {boolRow("hooks.enabled", t("启用 Hooks"), t("只影响这个 Agent 的非托管 Hook"))}
              {(inventory?.hooks ?? []).map((h) =>
                selectionRow(
                  "hooks",
                  { ...h, selectionKey: h.selectionKey ?? h.id, description: h.command },
                  undefined,
                  h.source === "policy" ? t("托管策略") : undefined,
                ),
              )}
            </Group>
          </>
        ) : tab === "context" ? (
          <>
            <Group title={t("上下文来源")} description={t("系统提示词里动态加进来的内容。关掉以后对应的内容不再发送。")}>
              {(inventory?.contextSources ?? []).map((c) =>
                boolRow(c.specKey, contextLabel(c.name)?.label ?? c.name, contextLabel(c.name)?.hint ?? c.description),
              )}
            </Group>
            <Group title={t("规则文件")} description={t("选择发送给这个 Agent 的规则文件。上下文来源开关和全局排除列表继续生效。")}>
              {(inventory?.rules ?? []).length === 0 ? (
                <p className="py-4 text-[12.5px] text-fg-3">{t("还没有规则文件")}</p>
              ) : (
                (inventory?.rules ?? []).map((r) =>
                  selectionRow("rules", { ...r, selectionKey: r.scope === "memory" ? "memory" : (r.path ?? r.id), description: r.path ?? r.name }),
                )
              )}
            </Group>
            <Group title={t("上下文压缩")} description={t("对话快占满上下文窗口时，把较早的内容整理成摘要。")}>
              {boolRow("compaction.auto", t("自动压缩"), t("超过阈值时自动压缩，不用手动 /compact"))}
              {numberRow("compaction.autoThreshold", t("压缩阈值"), t("占到上下文窗口的这个比例时开始压缩"), "%", 100)}
              {boolRow("compaction.microcompact", t("清理旧的工具结果"), t("发给模型时把较早的工具输出和图片换成简短说明，对话记录不变"))}
              {numberRow("compaction.microcompactThreshold", t("清理阈值"), t("占到上下文窗口的这个比例时清理旧的工具结果"), "%", 100)}
              {numberRow("compaction.keepRecentMessages", t("保留最近的消息"), t("压缩时原样保留的最近消息数"), t("条"))}
              {numberRow("compaction.restoreFiles", t("摘要后带回的文件"), t("摘要后按磁盘上的当前内容带回最近读写过的文件，最多这么多个"), t("个文件"))}
            </Group>
          </>
        ) : (
          <>
            <Group title={t("执行")}>
              {choiceRow("features.tasks", t("任务系统"), t("任务图可以跨会话保存、带依赖；待办清单只在当前会话里有效"), [
                { value: "task", label: t("任务图") },
                { value: "todo", label: t("待办清单") },
              ])}
              {boolRow("features.agentTeams", "Agent Teams", t("允许组建团队、派出有名字的队友并互相发消息"))}
              {boolRow("features.autoModeClassifier", t("Auto 模式分类器"), t("规则判定不了的操作交给分类器；关掉就问你"))}
              {numberRow("features.maxTurns", t("工具轮数上限"), t("单次请求最多连续调用多少轮工具；没设时用前端的默认值"), t("轮"))}
            </Group>
            <Group title={t("工具加载")}>
              {choiceRow("features.toolSearch", "ToolSearch", t("工具多的时候先只给模型看名字，用到再加载定义"), [
                { value: "off", label: tc("关闭", "off") },
                { value: "auto", label: t("自动") },
                { value: "on", label: t("总是") },
              ])}
              {numberRow("features.toolSearchAutoThreshold", t("自动启用的阈值"), t("工具定义超过上下文窗口的这个比例时启用"), "%")}
            </Group>
            <Group title={t("推理")}>
              {choiceRow("reasoning.mode", t("推理模式"), t("自动依据已知能力；未知模型不发送可选推理参数"), [
                { value: "auto", label: t("自动") },
                { value: "on", label: t("开启") },
                { value: "off", label: tc("关闭", "off") },
              ])}
              {numberRow("reasoning.budgetTokens", t("推理预算"), t("正整数，需小于最大输出；由协议校验支持情况"), "tokens")}
              {choiceRow("reasoning.effort", t("推理强度"), t("模型支持时生效"), [
                { value: "low", label: t("低") },
                { value: "medium", label: t("中") },
                { value: "high", label: t("高") },
                { value: "max", label: t("最高") },
              ])}
            </Group>
            <Group title={t("请求")}>
              {numberRow("features.maxRetries", t("失败重试次数"), t("遇到限流、过载和网络错误时自动重试"), t("次"))}
              {boolRow("features.promptCaching", t("提示词缓存"), t("兼容接口不认 cache_control 或 prompt_cache_key 时关掉"))}
              {boolRow("features.experimentalBetas", t("实验性 beta 头"), t("Anthropic 接口上带实验功能的 beta 头；网关不认的时候关掉"))}
            </Group>
            {OTHER_KEYS.some((path) => resolved.values[path]) && (
              <Group title={t("其他设置")} description={t("这几项在这里只能查看，要改就编辑 {file} 里的 harnesses.{name}。", { file: SETTINGS_FILE, name })}>
                {OTHER_KEYS.filter((path) => resolved.values[path]).map((path) => {
                  const value = v(path);
                  return (
                    <Row
                      key={path}
                      testId={path}
                      title={<span className="font-mono text-[13px]">{path}</span>}
                      tag={<SourceTag v={value} agent={name} path={path} />}
                      locked={lockedBy(value)}
                    >
                      <span className="font-mono text-[12.5px] text-fg-2">{formatValue(value.value)}</span>
                    </Row>
                  );
                })}
              </Group>
            )}
          </>
        )}
      </div>
    </div>
  );
}
