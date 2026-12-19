import { Bot, ClipboardList, FileText, Globe, ListTodo, Puzzle, RotateCcw, SquareTerminal, Users, Wrench } from "lucide-react";
import { useState } from "react";
import type { ToolInventoryItem } from "../../../shared/agent";
import { getLocale, t, tc } from "../../../shared/i18n";
import { Button, cn, Tooltip } from "../../design/primitives";
import { changeWorkspaceAgent } from "../../state/agents";
import { tokens } from "../../lib/format";
import { useWorkspaceData } from "../../state/customize";
import { applySelection, offByAgent, setKey } from "../agents/model";
import { builtinTools, TOOL_GROUPS, type ToolGroup, toolGroupLabel, unavailableReason } from "./model";
import { AgentSwitch, AgentTarget, Chips, DetailDrawer, Field, ItemRow, PageHeader, Section, Stat, TokenTag } from "./shared";

const GROUP_ICON: Record<ToolGroup, typeof FileText> = {
  files: FileText,
  execution: SquareTerminal,
  web: Globe,
  collaboration: Bot,
  planning: ClipboardList,
  tasks: ListTodo,
  teams: Users,
  extensions: Puzzle,
};

/** What the Agent loses when a tool is turned off, for the tools where that is not obvious. */
function offEffect(name: string): string | undefined {
  const effects: Partial<Record<string, string>> = {
    Bash: t("关闭后 Agent 不能执行任何命令，跑测试、装依赖、用 git 都要你自己来。"),
    Edit: t("关闭后 Agent 只能用 Write 整个覆盖文件，改动会变得很粗。"),
    Agent: t("关闭后不能派出子 Agent，探索和并行任务都在主会话里完成，上下文涨得更快。"),
    Skill: t("关闭后技能清单也不再发送，技能只能由你用 /名称 手动触发。"),
    ToolSearch: t("关闭后延迟加载的 MCP 工具就调用不了，需要把 MCP 改成全部加载。"),
    TodoWrite: t("关闭后右侧的任务清单不会再更新。"),
    AskUserQuestion: t("关闭后 Agent 遇到取舍会自己决定，或者用普通文字问你。"),
    ExitPlanMode: t("关闭后计划模式无法提交计划，只能由你手动退出。"),
  };
  return effects[name];
}

interface ToolRow {
  item: ToolInventoryItem;
  group: ToolGroup;
  description: string;
  /** Sent in full with every request. */
  perTurn: number;
  /** The Agent leaves it out (`tools.include` / `tools.exclude`); the switch turns it back on. */
  off: boolean;
  unavailable?: string;
}

function toRow(item: ToolInventoryItem): ToolRow {
  const known = builtinTools()[item.name];
  return {
    item,
    group: known?.group ?? "extensions",
    description: known?.description ?? item.description,
    perTurn: item.enabled && !item.deferred ? item.schema.value : 0,
    off: offByAgent("tools", item.reason),
    ...(item.enabled || offByAgent("tools", item.reason) ? {} : { unavailable: unavailableReason(item.name) }),
  };
}

/** Write the tool lists of the workspace's Agent; `changes` turns tools on or off. */
const setTools = (changes: [string, boolean][], message: (agent: string) => string) =>
  void changeWorkspaceAgent((spec, resolved) => applySelection(spec, resolved, "tools", changes), { message });

export function ToolsPage({ query }: { query: string }) {
  const { inventory, config } = useWorkspaceData();
  const [selected, setSelected] = useState<string | null>(null);

  const all = (inventory?.tools ?? []).filter((item) => !item.mcpServer).map(toRow);
  const rows = all.filter((row) => !query || `${row.item.name} ${row.description}`.toLowerCase().includes(query.toLowerCase()));
  const available = all.filter((row) => !row.unavailable && !row.off);
  const usable = all.filter((row) => !row.unavailable);
  const perTurn = available.reduce((n, row) => n + row.perTurn, 0);
  const tool = all.find((row) => row.item.name === selected);
  const rules = (["allow", "ask", "deny"] as const).flatMap((effect) =>
    ((config?.effective[effect]?.value ?? []) as string[]).map((rule) => ({ effect, rule })),
  );
  const rulesFor = (name: string) => rules.filter((r) => r.rule === name || r.rule.startsWith(`${name}(`)).map((r) => `${r.effect} ${r.rule}`);

  return (
    <>
      <PageHeader
        icon={<Wrench />}
        title={t("工具")}
        en="Tools"
        description={t("Agent 内置的工具。每个启用的工具每轮都要发送完整定义；用不到的关掉，既省上下文，模型也少一个选项。关掉的工具模型看不到，也调用不了。")}
        actions={
          <>
            <AgentTarget tab="tools" />
            <Tooltip content={t("删掉这个 Agent 自己的 tools.include 和 tools.exclude，回到继承的工具开关")}>
              <span>
                <Button
                  variant="secondary"
                  onClick={() =>
                    void changeWorkspaceAgent((spec) => setKey(setKey(spec, "tools.include", undefined), "tools.exclude", undefined), {
                      message: (agent) => t("已恢复 Agent「{agent}」的工具开关", { agent }),
                    })
                  }
                >
                  <RotateCcw />
                  {t("恢复默认")}
                </Button>
              </span>
            </Tooltip>
          </>
        }
      />

      <div className="mb-5 grid grid-cols-3 gap-2.5">
        <Stat label={t("已启用")} value={`${available.length} / ${all.length}`} sub={t("{count} 个当前不可用", { count: all.length - usable.length })} />
        <Stat label={t("每轮占用")} value={`${tokens(perTurn)} tokens`} sub={t("工具定义随每个请求发送")} />
        <div className="rounded-xl border border-line bg-surface px-3 py-2.5">
          <div className="text-[11px] text-fg-3">{t("快速设置")}</div>
          <div className="mt-1.5 flex gap-1.5">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setTools(
                  usable.map((row) => [row.item.name, row.item.readOnly]),
                  (agent) => t("Agent「{agent}」只保留只读工具", { agent }),
                )
              }
            >
              {t("只读")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setTools(
                  usable.filter((row) => row.off).map((row) => [row.item.name, true]),
                  (agent) => t("Agent「{agent}」的工具已全部打开", { agent }),
                )
              }
            >
              {t("全部启用")}
            </Button>
          </div>
        </div>
      </div>

      {TOOL_GROUPS.map((group) => {
        const items = rows.filter((row) => row.group === group);
        if (items.length === 0) return null;
        const Icon = GROUP_ICON[group];
        const on = items.filter((row) => !row.unavailable && !row.off);
        return (
          <Section
            key={group}
            title={toolGroupLabel(group)}
            meta={`${on.length}/${items.length} · ${tokens(on.reduce((n, row) => n + row.perTurn, 0))} tokens`}
          >
            {items.map((row) => (
              <ItemRow
                key={row.item.name}
                selected={selected === row.item.name}
                onClick={() => setSelected(row.item.name)}
                dimmed={!!row.unavailable || row.off}
                icon={<Icon />}
                title={<span className="font-mono">{row.item.name}</span>}
                badges={
                  <>
                    <span
                      className={cn(
                        "rounded-[5px] px-1.5 text-[10.5px] leading-[18px]",
                        row.item.readOnly ? "bg-surface-3 text-fg-3" : "bg-warning/12 text-warning",
                      )}
                    >
                      {row.item.readOnly ? t("只读") : t("会修改")}
                    </span>
                    {row.item.deferred && !row.unavailable && <span className="text-[10.5px] text-fg-3">{t("按需加载")}</span>}
                  </>
                }
                description={row.description}
                right={
                  <>
                    <TokenTag value={row.perTurn} per={t("/轮")} />
                    {row.unavailable && <span className="text-right text-[11px] text-fg-3">{row.unavailable}</span>}
                    <AgentSwitch kind="tools" name={row.item.name} />
                  </>
                }
              />
            ))}
          </Section>
        );
      })}
      {rows.length === 0 && <div className="py-16 text-center text-[13px] text-fg-3">{t("没有匹配的工具")}</div>}

      <DetailDrawer
        open={!!tool}
        onClose={() => setSelected(null)}
        title={tool && <span className="font-mono">{tool.item.name}</span>}
        subtitle={tool && `${toolGroupLabel(tool.group)} · ${tool.item.readOnly ? t("只读") : t("会修改文件或环境")}`}
      >
        {tool && (
          <>
            <p className="mb-4 text-[13px] leading-[1.6] text-fg-2">{tool.description}</p>
            <div className="mb-4 grid grid-cols-2 gap-2">
              <Stat
                label={t("定义大小")}
                value={`${tool.item.schema.value.toLocaleString(getLocale())} tokens`}
                sub={tool.item.deferred ? t("按需加载，用到时才发送") : t("每轮随请求发送")}
              />
              <Stat
                label={t("默认权限")}
                value={tool.item.readOnly ? t("免确认") : t("需要确认")}
                sub={tool.item.readOnly ? t("只读操作直接执行") : t("询问模式下先问你")}
              />
            </div>
            {tool.unavailable && (
              <Field label={t("当前不可用")}>
                <div className="text-[13px] text-fg-2">{tool.unavailable}</div>
              </Field>
            )}
            {offEffect(tool.item.name) && (
              <Field label={t("关闭后会怎样")}>
                <div className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[12.5px] leading-[1.6] text-fg-2">{offEffect(tool.item.name)}</div>
              </Field>
            )}
            <Field label={t("相关的权限规则")} hint={t("关掉工具和写 deny 规则不一样：deny 规则拦住调用，工具定义仍然会发送；关掉工具则两者都没有。")}>
              {rulesFor(tool.item.name).length > 0 ? (
                <Chips items={rulesFor(tool.item.name)} />
              ) : (
                <div className="text-[12.5px] text-fg-3">{t("没有针对这个工具的规则")}</div>
              )}
            </Field>
            <Field label={t("开关")}>
              <div className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2">
                <span className="text-[12.5px] text-fg-2">{tool.unavailable ?? (tool.off ? t("这个 Agent 关掉了它") : tc("打开", "on"))}</span>
                {!tool.unavailable && <AgentSwitch kind="tools" name={tool.item.name} checked={!tool.off} />}
              </div>
            </Field>
          </>
        )}
      </DetailDrawer>
    </>
  );
}
