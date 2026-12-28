import { Bot, Check, ChevronDown, ClipboardList, Cpu, Lightbulb, Lock, Search, Settings2, ShieldAlert, ShieldCheck, Zap } from "lucide-react";
import { Popover } from "radix-ui";
import { useEffect, useState } from "react";
import type { HarnessSummary } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";
import type { Effort, PermissionMode, StandardMode } from "../../agent/viewModel";
import { BrandIcon } from "../../design/BrandIcon";
import { exactModelId, matchesModel } from "../../lib/modelChoices";
import { useSessionModels } from "../../lib/modelIndex";
import { modes, reviewExplanation } from "../../lib/modes";
import { useSettings } from "../../state/settings";
import { cn, Kbd, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tooltip } from "../../design/primitives";
import { SessionGrants, YoloConfirmation } from "./SessionAccess";
import { useActiveView } from "../../state/sessions";
import { useWorkspaces } from "../../state/workspaces";
import { SHIFT } from "../../lib/platform";

const pill =
  "no-drag inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg data-[state=open]:bg-surface-2 data-[state=open]:text-fg [&_svg]:size-[14px]";

export { modes } from "../../lib/modes";

export function efforts(): { id: Effort; label: string; budget: string }[] {
  return [
    { id: "off", label: tc("关闭", "off"), budget: t("不思考") },
    { id: "default", label: t("默认"), budget: t("由模型决定") },
    { id: "low", label: t("低"), budget: "low" },
    { id: "medium", label: t("中"), budget: "medium" },
    { id: "high", label: t("高"), budget: "high" },
    { id: "max", label: t("最大"), budget: "max" },
  ];
}

export const MODE_STYLE: Record<PermissionMode, { icon: typeof Zap; className: string }> = {
  yolo: { icon: ShieldAlert, className: "!text-danger bg-danger/10 hover:!bg-danger/15" },
  default: { icon: ShieldCheck, className: "" },
  plan: { icon: ClipboardList, className: "!text-info bg-info/10 hover:!bg-info/15" },
  auto: { icon: Zap, className: "!text-warning bg-warning/10 hover:!bg-warning/15" },
};

export function ModePicker({
  mode,
  onChange,
  onDraftActivated,
  review,
  onRetry,
}: {
  mode: PermissionMode;
  onChange: (m: StandardMode) => void;
  onDraftActivated: () => void;
  review?: import("../../../shared/agent").SessionState["autoReview"];
  onRetry?: () => void;
}) {
  const workspaceId = useWorkspaces((s) => s.activeId);
  const view = useActiveView();
  const sessionId = view?.id ?? null;
  const [panel, setPanel] = useState<{ kind: "yolo" | "grants"; workspaceId: string; sessionId: string | null }>();
  const openPanel = (kind: "yolo" | "grants") => workspaceId && setPanel({ kind, workspaceId, sessionId });
  const close = () => setPanel(undefined);
  const visible = panel && workspaceId === panel.workspaceId && sessionId === panel.sessionId;
  useEffect(() => {
    if (panel && !visible) setPanel(undefined);
  }, [panel, visible]);
  const grants = view?.permissionGrants?.length ?? 0;
  const fallback = mode === "auto" && review?.status !== "ready" ? review : undefined;
  const all = modes();
  const current = mode === "yolo" ? "YOLO" : (all.find((m) => m.id === mode) ?? all[0]!).label;
  const Icon = MODE_STYLE[mode].icon;
  return (
    <>
      <Menu>
        <Tooltip
          content={mode === "yolo" ? t("本次会话跳过常规审批，点击切换模式") : fallback ? reviewExplanation(fallback) : t("权限模式")}
          keys={[SHIFT, "Tab"]}
          side="top"
        >
          <MenuTrigger asChild>
            <button type="button" className={cn(pill, MODE_STYLE[mode].className)}>
              <Icon />
              {fallback ? (fallback.status === "paused" ? t("自动审核已暂停") : fallback.status === "off" ? t("自动审核已关闭") : t("自动审核异常")) : current}
            </button>
          </MenuTrigger>
        </Tooltip>
        <MenuContent side="top" className="w-[300px]">
          <MenuLabel>{t("权限模式")}</MenuLabel>
          {fallback && (
            <>
              <p className="px-2 py-1 text-xs text-warning">{reviewExplanation(fallback)}</p>
              {fallback.canRetry && <MenuItem onSelect={onRetry}>{t("下次调用重试自动审核")}</MenuItem>}
              <MenuSeparator />
            </>
          )}
          {all.map((m) => {
            const MIcon = MODE_STYLE[m.id].icon;
            return (
              <MenuItem
                key={m.id}
                onSelect={() => onChange(m.id)}
                className="h-auto items-start py-2"
                icon={<MIcon className={cn("mt-0.5", m.id === "plan" && "text-info", m.id === "auto" && "text-warning")} />}
                hint={m.id === mode ? <Check className="mt-0.5 size-3.5 text-accent" /> : undefined}
              >
                <span className="block font-medium">{m.label}</span>
                <span className="block whitespace-normal text-[12px] text-fg-3">{m.hint}</span>
              </MenuItem>
            );
          })}
          {mode !== "yolo" ? (
            <MenuItem onSelect={() => openPanel("yolo")} className="h-auto items-start py-2" icon={<ShieldAlert className="mt-0.5 text-danger" />}>
              <span className="block font-medium">{t("YOLO · 免询问")}</span>
              <span className="block whitespace-normal text-[12px] text-fg-3">{t("仅本次会话跳过常规审批，沙箱范围不变")}</span>
            </MenuItem>
          ) : (
            <MenuItem onSelect={() => onChange("default")} icon={<ShieldAlert className="text-danger" />}>
              {t("退出 YOLO，恢复询问")}
            </MenuItem>
          )}
          <MenuSeparator />
          {grants > 0 && (
            <MenuItem onSelect={() => openPanel("grants")} icon={<ShieldCheck />}>
              {t("本会话授权 · {count}", { count: grants })}
              <span className="block whitespace-normal text-[12px] text-fg-3">
                {mode === "plan" || mode === "yolo" ? t("当前暂停使用，点击查看或撤销") : t("在询问与自动模式下生效，点击撤销")}
              </span>
            </MenuItem>
          )}
          <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11.5px] text-fg-3">
            <Kbd>{SHIFT}</Kbd>
            <Kbd>Tab</Kbd>
            {t("在模式之间切换")}
          </div>
        </MenuContent>
      </Menu>
      {visible && panel.kind === "yolo" && (
        <YoloConfirmation workspaceId={panel.workspaceId} sessionId={sessionId} onClose={close} onDraftActivated={onDraftActivated} />
      )}
      {visible && panel.kind === "grants" && <SessionGrants onClose={close} />}
    </>
  );
}

/**
 * Model picker: the profiles in settings.json, grouped by provider, and any
 * model name or profile id typed in.
 */
export function ModelPicker({
  model,
  onChange,
  open: openProp,
  onOpenChange,
}: {
  model: string | undefined;
  onChange: (id: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [openState, setOpenState] = useState(false);
  const { models, labels, defaultModel } = useSessionModels();
  const selected = model ?? defaultModel;
  const shown = selected ? (labels.get(selected) ?? selected) : t("未选择模型");
  const open = openProp ?? openState;
  const setOpen = (v: boolean) => {
    setOpenState(v);
    onOpenChange?.(v);
  };
  const [query, setQuery] = useState("");
  const typed = query.trim();
  const matches = typed ? models.filter((m) => matchesModel(m, typed)) : models;
  const choose = (id: string) => {
    onChange(id);
    setOpen(false);
    setQuery("");
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setQuery("");
      }}
    >
      <Popover.Trigger asChild>
        {/* The name keeps the visible model so speech input can target the button by what it shows. */}
        <button type="button" className={cn(pill, "min-w-0 max-w-[240px]")} title={shown} aria-label={t("选择模型：{model}", { model: shown })}>
          <Cpu className="shrink-0" />
          <span className="truncate">{shown}</span>
          <ChevronDown className="!size-3 shrink-0 text-fg-3" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="pop-in z-[70] w-[340px] overflow-hidden rounded-xl border border-line bg-elevated shadow-pop outline-none"
        >
          <form
            className="flex h-10 items-center gap-2 border-b border-line px-3"
            onSubmit={(e) => {
              e.preventDefault();
              const id = exactModelId(matches, typed);
              if (id) choose(id);
            }}
          >
            <Search className="size-3.5 text-fg-3" />
            <input
              // biome-ignore lint/a11y/noAutofocus: the picker opens to type a model
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("搜索已配置的模型")}
              className="h-full flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3"
            />
          </form>
          <div className="scroll-thin max-h-[320px] overflow-y-auto p-1">
            {matches.map((m) => (
              <button
                key={m.id}
                type="button"
                title={[...new Set([m.name, m.model, m.id])].join(" · ")}
                onClick={() => choose(m.id)}
                className={cn(
                  "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left text-[13px] text-fg hover:bg-surface-2",
                  m.id === selected && "bg-surface-2",
                )}
              >
                <BrandIcon id={m.icon} size={16} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{m.label}</span>
                  {m.detail && <span className="block truncate text-[11.5px] text-fg-3">{m.detail}</span>}
                </span>
                <span className="max-w-[34%] truncate text-[11.5px] text-fg-3">{m.provider}</span>
                {m.id === selected && <Check className="size-3.5 shrink-0 text-accent" />}
              </button>
            ))}
            {model && !labels.has(model) && (
              <p className="px-2 py-2 text-[12px] leading-relaxed text-warning">
                {t("当前 profile「{model}」未配置，请选择列表中的模型或打开模型设置。", { model })}
              </p>
            )}
            {typed && typed !== model && !matches.length && (
              <p role="alert" className="px-2 py-2 text-[12px] leading-relaxed text-fg-3">
                {t("没有这个 profile，请先到模型设置添加完整连接。")}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              useSettings.getState().openSettings("models");
            }}
            className="flex h-9 w-full items-center gap-2 border-t border-line px-3 text-left text-[12px] text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg"
          >
            <Settings2 className="size-3.5" />
            {t("管理服务商和模型")}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function EffortPicker({
  effort,
  onChange,
  open,
  onOpenChange,
}: {
  effort: Effort;
  onChange: (e: Effort) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const levels = efforts();
  const current = levels.find((e) => e.id === effort) ?? levels[1]!;
  const level = effort === "off" ? 0 : effort === "default" ? 2 : ["low", "medium", "high", "max"].indexOf(effort) + 1;
  return (
    <Menu {...(open !== undefined ? { open } : {})} {...(onOpenChange ? { onOpenChange } : {})}>
      <Tooltip content={t("思考强度：{level}", { level: current.label })} side="top">
        <MenuTrigger asChild>
          <button type="button" aria-label={t("思考强度：{level}", { level: current.label })} className={cn(pill, effort === "off" && "text-fg-3")}>
            <Lightbulb className={cn(effort !== "off" && effort !== "low" && "text-accent")} />
            <span className="flex h-3 items-end gap-[2px]">
              {[1, 2, 3, 4].map((n) => (
                <span
                  key={n}
                  className={cn("w-[3px] rounded-full transition-colors", n <= level ? "bg-current" : "bg-fg-4/60")}
                  style={{ height: 4 + n * 2 }}
                />
              ))}
            </span>
          </button>
        </MenuTrigger>
      </Tooltip>
      <MenuContent side="top" className="w-[220px]">
        <MenuLabel>{t("思考强度")}</MenuLabel>
        {levels.map((e) => (
          <MenuItem key={e.id} onSelect={() => onChange(e.id)} hint={e.budget} selected={e.id === effort}>
            {e.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/**
 * The Agent a session runs with. A new session picks one (hidden while the
 * workspace has only one Agent); an open session shows its Agent, locked,
 * when it is not the workspace's default.
 */
export function AgentPicker({
  agents,
  fallback,
  agent,
  locked,
  onChange,
}: {
  agents: HarnessSummary[];
  /** The workspace's default Agent. */
  fallback: string;
  agent: string | undefined;
  locked: boolean;
  onChange: (name: string | undefined) => void;
}) {
  const current = agent ?? fallback;
  if (locked) {
    if (current === fallback) return null;
    return (
      <Tooltip content={t("会话创建时选定 Agent，之后不能更换")} side="top">
        <span className={cn(pill, "cursor-default hover:bg-transparent hover:text-fg-2")}>
          <Bot />
          {current}
          <Lock className="!size-3 text-fg-4" />
        </span>
      </Tooltip>
    );
  }
  if (agents.length < 2) return null;
  // The workspace's default Agent needs no label: the icon alone opens the list, and a picked Agent shows its name.
  const picked = current !== fallback;
  return (
    <Menu>
      <Tooltip content={picked ? t("这个会话用哪个 Agent") : t("这个会话用项目默认的 Agent「{name}」", { name: current })} side="top">
        <MenuTrigger asChild>
          <button
            type="button"
            aria-label={t("Agent：{name}", { name: current })}
            className={cn(pill, picked && "!text-accent bg-accent-soft hover:!bg-accent-soft")}
          >
            <Bot />
            {picked && current}
            <ChevronDown className="!size-3 text-fg-3" />
          </button>
        </MenuTrigger>
      </Tooltip>
      <MenuContent side="top" className="w-[300px]">
        <MenuLabel>Agent</MenuLabel>
        {agents.map((a) => {
          const broken = a.errors.length > 0;
          return (
            <MenuItem
              key={a.name}
              disabled={broken}
              onSelect={() => onChange(a.name === fallback ? undefined : a.name)}
              className="h-auto items-start py-2 data-[disabled]:opacity-50"
              icon={<Bot className="mt-0.5" />}
              hint={a.name === current ? <Check className="mt-0.5 size-3.5 text-accent" /> : undefined}
            >
              <span className="flex items-center gap-1.5 font-medium">
                {a.name}
                {a.name === fallback && <span className="rounded-md bg-surface-3 px-1.5 py-px text-[10.5px] font-medium text-fg-3">{t("项目默认")}</span>}
              </span>
              {broken ? (
                <span className="block whitespace-normal text-[12px] text-danger">{t("不可用：{error}", { error: a.errors[0] ?? "" })}</span>
              ) : (
                a.description && <span className="block whitespace-normal text-[12px] text-fg-3">{a.description}</span>
              )}
            </MenuItem>
          );
        })}
        <MenuSeparator />
        <MenuItem icon={<Settings2 />} onSelect={() => void import("../../state/agents").then(({ useAgents }) => useAgents.getState().openAgents(current))}>
          {t("管理 Agent…")}
        </MenuItem>
        <div className="px-2 py-1.5 text-[11.5px] text-fg-3">{t("会话创建后不能更换 Agent")}</div>
      </MenuContent>
    </Menu>
  );
}
