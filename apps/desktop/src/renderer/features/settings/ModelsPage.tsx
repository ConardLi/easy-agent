import { Check, ChevronDown, ChevronRight, ExternalLink, Eye, EyeOff, Minus, Plus, Search, Settings2, Star, Trash2, TriangleAlert } from "lucide-react";
import { Popover } from "radix-ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { t, tc } from "../../../shared/i18n";
import { type BrandId, BrandIcon, modelBrand } from "../../design/BrandIcon";
import { Modal } from "../../design/Overlays";
import { Button, cn, IconButton, Segmented, Switch, Tooltip } from "../../design/primitives";
import { desktop } from "../../lib/desktop";
import { modelLabel } from "../../lib/modelChoices";
import { listModels, matchesModel, modelById } from "../../lib/modelIndex";
import {
  type ModelEntry,
  type Protocol,
  type ProviderConfig,
  type ProviderTemplate,
  modelEntry,
  protocols,
  requestPath,
  templateById,
  templates,
} from "../../lib/models";
import { SCOPE_FILE, scopeLabel, WRITE_SCOPES, type WriteScope } from "../../lib/scopes";
import { updateAgent, useSettings } from "../../state/settings";
import { type AgentSettings, type SettingKey, TODO_SETTINGS } from "./agentSettings";
import { availableHandle, changeProviderConnection, draftKeyName, keyName, profilesByModel, visibleProviders } from "./providers";
import { DiscoverDialog, ModelTest, SaveDialog } from "./ModelSetup";
import { EnvOnlyBadge, ScopeTag, Select } from "./controls";

/* ------------------------------------------------------------------ */
/* Shared bits                                                         */
/* ------------------------------------------------------------------ */

const FAMILY: Partial<Record<BrandId, string>> = {
  claude: "Claude",
  openai: "GPT",
  codex: "GPT",
  gemini: "Gemini",
  gemma: "Gemma",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  kimi: "Kimi",
  chatglm: "GLM",
  minimax: "MiniMax",
  doubao: "Doubao",
  grok: "Grok",
  mistral: "Mistral",
  meta: "Llama",
};

const familyOf = (model: string) => FAMILY[modelBrand(model) as BrandId] ?? t("其他");

function groupByFamily<T extends { model: string }>(list: T[]): [string, T[]][] {
  const map = new Map<string, T[]>();
  for (const m of list) map.set(familyOf(m.model), [...(map.get(familyOf(m.model)) ?? []), m]);
  return [...map.entries()];
}

const protocolLabel = (protocol: Protocol): string =>
  ({ anthropic: "Anthropic", "openai-chat": t("OpenAI 兼容"), "openai-responses": "OpenAI Responses", gemini: "Gemini" })[protocol];

const isEnvRef = (v: string) => /^\$\{[A-Z0-9_]+\}$/i.test(v.trim());

function keyText(p: ProviderConfig): string {
  if (p.key.kind === "env") return `\${${p.key.name}}`;
  if (p.key.kind === "keychain") return p.key.masked;
  if (p.key.kind === "inline") return t("已写在配置文件里");
  if (p.key.kind === "helper") return t("已绑定辅助命令");
  return "";
}

const useAgent = (): AgentSettings => useSettings((s) => s.agent)!;
const update = (fn: (a: AgentSettings) => AgentSettings, keys: SettingKey[]) => void updateAgent(fn, keys);

/** A virtual provider for a template that has not been configured yet. */
function fromTemplate(template: ProviderTemplate): ProviderConfig {
  return {
    id: template.id,
    templateId: template.id,
    name: template.name,
    icon: template.icon,
    protocol: template.protocol,
    baseURL: template.baseURL,
    key: { kind: "none" },
    ...(template.local ? { authentication: { type: "none" as const } } : {}),
    enabled: false,
    headers: [],
    models: template.catalog.slice(0, 2),
    scope: "user",
  };
}

/* ------------------------------------------------------------------ */
/* Model picker for the default models                                 */
/* ------------------------------------------------------------------ */

function ModelSelect({ value, onChange, inherit }: { value?: string; onChange: (v: string | undefined) => void; inherit?: string }) {
  const providers = useSettings((s) => s.providers);
  const scope = useSettings((s) => s.writeScope);
  const visible = visibleProviders(providers, scope);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const models = listModels(visible).filter((m) => matchesModel(m, q));
  const current = value ? modelById(value) : null;
  const groups = [...new Set(models.map((m) => m.providerId))];

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="flex h-9 w-[300px] max-w-full items-center gap-2.5 rounded-[10px] border border-line bg-surface px-2.5 text-left text-[13px] text-fg transition-colors hover:border-line-strong data-[state=open]:border-accent-line"
        >
          {current ? (
            <>
              <BrandIcon id={current.icon} size={18} />
              <span className="min-w-0 flex-1 truncate">{current.label}</span>
              <span className="truncate text-[11.5px] text-fg-3">{current.provider}</span>
            </>
          ) : (
            <span className="flex-1 text-fg-3">{inherit ?? t("选择已配置的模型")}</span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-fg-3" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          collisionPadding={12}
          className="pop-in z-[95] w-[320px] overflow-hidden rounded-xl border border-line bg-elevated shadow-pop outline-none"
        >
          <div className="flex h-10 items-center gap-2 border-b border-line px-3">
            <Search className="size-3.5 text-fg-3" />
            <input
              // biome-ignore lint/a11y/noAutofocus: the picker opens to search
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("搜索模型")}
              className="h-full flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3"
            />
          </div>
          <div className="scroll-thin max-h-[320px] overflow-y-auto p-1">
            {visible.length < providers.length && (
              <p className="px-2 py-1 text-xs text-fg-3">{t("仅显示此配置可引用的模型。可切换到项目或本机配置查看更多模型。")}</p>
            )}
            {inherit && (
              <button
                type="button"
                onClick={() => {
                  onChange(undefined);
                  setOpen(false);
                }}
                className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-fg-2 hover:bg-surface-2"
              >
                <span className="size-[18px] rounded-md border border-dashed border-fg-4" />
                {inherit}
                {!value && <Check className="ml-auto size-3.5 text-accent" />}
              </button>
            )}
            {groups.map((pid) => {
              const p = providers.find((x) => x.id === pid);
              return (
                <div key={pid}>
                  <div className="flex items-center gap-1.5 px-2 pb-1 pt-2 text-[11px] font-medium text-fg-3">
                    <BrandIcon id={p?.icon} size={11} />
                    {p?.name}
                  </div>
                  {models
                    .filter((m) => m.providerId === pid)
                    .map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          onChange(m.id);
                          setOpen(false);
                        }}
                        className={cn(
                          "flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-fg hover:bg-surface-2",
                          m.id === value && "bg-surface-2",
                        )}
                      >
                        <BrandIcon id={m.icon} size={18} />
                        <span className="min-w-0 flex-1 truncate" title={m.model}>
                          {m.label}
                        </span>
                        {m.detail && <span className="max-w-[45%] truncate font-mono text-[11px] text-fg-3">{m.detail}</span>}
                        {m.id === value && <Check className="size-3.5 text-accent" />}
                      </button>
                    ))}
                </div>
              );
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/* ------------------------------------------------------------------ */
/* Default models                                                      */
/* ------------------------------------------------------------------ */

function DefaultsPane({ onAdd }: { onAdd: () => void }) {
  const agent = useAgent();
  const hasModels = useSettings((state) => listModels(state.providers).length > 0);
  const sources = useSettings((s) => s.sources);
  const updateAgent = update;

  const rows = [
    { key: "defaultModel", title: t("默认模型"), hint: t("新会话用这个模型，/model 可以在会话里临时换"), value: agent.defaultModel, role: null },
    {
      key: "modelRoles.background",
      title: t("后台任务"),
      hint: t("后台子 Agent 和团队队友。选一个便宜快速的模型能省不少钱"),
      value: agent.modelRoles.background,
      role: "background",
    },
    { key: "modelRoles.think", title: t("深度思考"), hint: t("开启扩展思考的请求改用这个模型"), value: agent.modelRoles.think, role: "think" },
    { key: "modelRoles.compaction", title: t("上下文压缩"), hint: t("为长会话生成摘要的模型"), value: agent.modelRoles.compaction, role: "compaction" },
    { key: "modelRoles.webFetch", title: t("网页摘要"), hint: t("提取网页内容的模型"), value: agent.modelRoles.webFetch, role: "webFetch" },
    {
      key: "modelRoles.longContext",
      title: t("长上下文"),
      hint: t("对话快要超出默认模型的上下文时切换过去"),
      value: agent.modelRoles.longContext,
      role: "longContext",
    },
    { key: "autoModeModel", title: t("自动模式审核"), hint: t("自动模式下判断每个工具调用是否安全，选一个快的小模型"), value: undefined, role: "autoMode" },
  ] as const;
  const todo = (k: string) => (k in TODO_SETTINGS ? <EnvOnlyBadge variable={TODO_SETTINGS[k]!} /> : null);

  return (
    <div className="@container/models max-w-[760px] px-4 py-5 @min-[560px]/pane:px-10 @min-[560px]/pane:py-8">
      <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-fg">{t("默认模型")}</h2>
      <p className="mt-1 text-[13px] text-fg-3">{t("不同的任务可以交给不同的模型。没有单独指定的，都用默认模型。")}</p>
      {!hasModels && (
        <p role="status" className="mt-4 rounded-xl border border-warning/25 bg-warning/5 p-4 text-[13px] text-fg-2">
          {t("还没有配置模型。选择服务商，或连接自定义地址。选择模型后即可检测并保存。")}
          <button type="button" onClick={onAdd} className="mt-2 block font-medium text-accent hover:underline">
            {t("连接自定义服务")}
          </button>
        </p>
      )}

      <div className="mt-6 divide-y divide-line rounded-xl border border-line bg-canvas">
        {rows.map((r) => (
          <div
            key={r.key}
            className="flex flex-col items-start justify-between gap-3 px-4 py-4 @min-[560px]/models:flex-row @min-[560px]/models:items-center @min-[560px]/models:gap-6"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[13.5px] font-medium text-fg">
                {r.title}
                {todo(r.key) ?? <ScopeTag scope={sources[r.key as SettingKey]} />}
              </div>
              <div className="mt-0.5 text-[12.5px] text-fg-3">{r.hint}</div>
            </div>
            <span className={cn(r.role === "autoMode" && "pointer-events-none opacity-45")}>
              <ModelSelect
                value={r.value}
                inherit={r.role ? t("跟随默认模型") : undefined}
                onChange={(v) => {
                  if (r.role === null) {
                    if (v) updateAgent((a) => ({ ...a, defaultModel: v }), ["defaultModel"]);
                  } else if (r.role !== "autoMode") updateAgent((a) => ({ ...a, modelRoles: { ...a.modelRoles, [r.role]: v } }), [r.key as SettingKey]);
                }}
              />
            </span>
          </div>
        ))}
      </div>

      <h3 className="mt-8 text-[14px] font-semibold text-fg">{t("思考")}</h3>
      <div className="mt-3 divide-y divide-line rounded-xl border border-line bg-canvas">
        <div className="flex flex-col items-start justify-between gap-3 px-4 py-4 @min-[560px]/models:flex-row @min-[560px]/models:items-center @min-[560px]/models:gap-6">
          <div>
            <div className="flex items-center gap-2 text-[13.5px] font-medium text-fg">
              {t("推理模式")}
              <ScopeTag scope={sources.reasoningMode} />
            </div>
          </div>
          <Segmented
            value={agent.reasoningMode}
            onChange={(reasoningMode) => updateAgent((a) => ({ ...a, reasoningMode }), ["reasoningMode"])}
            options={[
              { value: "auto", label: t("自动") },
              { value: "on", label: t("开启") },
              { value: "off", label: tc("关闭", "off") },
            ]}
          />
        </div>
        <div className="flex flex-col items-start justify-between gap-3 px-4 py-4 @min-[560px]/models:flex-row @min-[560px]/models:items-center @min-[560px]/models:gap-6">
          <div>
            <div className="flex items-center gap-2 text-[13.5px] font-medium text-fg">
              {t("思考强度")}
              <ScopeTag scope={sources.effortLevel} />
            </div>
          </div>
          <Segmented
            value={agent.effortLevel}
            onChange={(effortLevel) => updateAgent((a) => ({ ...a, effortLevel }), ["effortLevel"])}
            options={[
              { value: "", label: t("自动") },
              { value: "low", label: t("低") },
              { value: "medium", label: t("中") },
              { value: "high", label: t("高") },
              { value: "max", label: t("最大") },
            ]}
          />
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Dialogs                                                             */
/* ------------------------------------------------------------------ */

function ModelDialog({
  entry,
  existing,
  onSave,
  onClose,
}: {
  entry: ModelEntry | null;
  existing: string[];
  onSave: (m: ModelEntry) => void;
  onClose: () => void;
}) {
  const [m, setM] = useState<ModelEntry>(entry ?? modelEntry("", ""));
  const [advanced, setAdvanced] = useState(false);
  const model = m.model.trim();
  const handle = m.handle.trim() || availableHandle(model, existing);
  const taken = existing.includes(handle) && handle !== entry?.handle;

  function submit() {
    // An upstream ID may change temporarily while typing. Only a confirmed
    // replacement should drop the previous model's overrides and discovery.
    const fields = entry && model !== entry.model.trim() ? modelEntry(handle, model) : m;
    onSave({ ...fields, handle, model, enabled: m.enabled, displayName: m.displayName?.trim() || undefined });
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      width={480}
      title={entry ? t("编辑模型") : t("添加模型")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={!model || taken} onClick={submit}>
            {t("完成")}
          </Button>
        </>
      }
    >
      <label className="mb-4 block">
        <span className="mb-1.5 block text-[12.5px] font-medium text-fg-2">{t("模型 ID")}</span>
        <input
          // biome-ignore lint/a11y/noAutofocus: the dialog opens to type the id
          autoFocus
          value={m.model}
          onChange={(e) => setM((x) => ({ ...x, model: e.target.value }))}
          placeholder={t("例如 deepseek-chat")}
          className="h-9 w-full rounded-[10px] border border-line bg-surface px-3 font-mono text-[13px] text-fg outline-none focus:border-accent-line"
        />
      </label>
      <div className="mb-4">
        <div className="mb-1.5 flex items-center justify-between gap-3">
          <label htmlFor="model-display-name" className="shrink-0 text-[12.5px] font-medium text-fg-2">
            {t("显示名称")}
          </label>
          {m.handle.trim() && handle !== model && (
            <button
              type="button"
              className="min-w-0 truncate text-xs text-accent hover:underline"
              title={handle}
              onClick={() => setM((x) => ({ ...x, displayName: handle }))}
            >
              {t("使用配置 ID")} · {handle}
            </button>
          )}
        </div>
        <input
          id="model-display-name"
          value={m.displayName ?? ""}
          onChange={(e) => setM((x) => ({ ...x, displayName: e.target.value }))}
          placeholder={model || t("默认使用模型 ID")}
          className="h-9 w-full rounded-[10px] border border-line bg-surface px-3 text-[13px] text-fg outline-none focus:border-accent-line"
        />
      </div>
      <button
        type="button"
        aria-expanded={advanced}
        onClick={() => setAdvanced((v) => !v)}
        className="flex items-center gap-1 text-[12.5px] text-fg-3 hover:text-fg"
      >
        <ChevronRight className={cn("size-3.5 transition-transform", advanced && "rotate-90")} />
        {t("自定义配置 ID")}
      </button>
      {advanced && (
        <label className="mt-3 block">
          <span className="mb-1 block text-[11.5px] text-fg-3">{t("配置 ID（在 /model 和角色设置中使用）")}</span>
          <input
            value={m.handle}
            onChange={(e) => setM((x) => ({ ...x, handle: e.target.value.replace(/\s/g, "-") }))}
            placeholder={handle || t("跟模型 ID 相同")}
            className="h-8 w-full rounded-lg border border-line bg-canvas px-2.5 font-mono text-[12.5px] text-fg outline-none focus:border-accent-line"
          />
          {taken && <span className="mt-1 block text-[11.5px] text-danger">{t("这个句柄已被别的模型使用")}</span>}
        </label>
      )}
    </Modal>
  );
}

function AddProviderDialog({ onAdd, onClose }: { onAdd: (name: string, protocol: Protocol, baseURL: string) => void; onClose: () => void }) {
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("openai-chat");
  const [url, setUrl] = useState("");
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      width={440}
      title={t("添加服务商")}
      description={t("公司网关、自建推理服务，或者任何兼容这几种接口的服务。")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={!name.trim()} onClick={() => onAdd(name.trim(), protocol, url.trim())}>
            {t("添加")}
          </Button>
        </>
      }
    >
      <label className="mb-4 block">
        <span className="mb-1.5 block text-[12.5px] font-medium text-fg-2">{t("名称")}</span>
        <input
          // biome-ignore lint/a11y/noAutofocus: the dialog opens to type
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("例如 公司网关")}
          className="h-9 w-full rounded-[10px] border border-line bg-surface px-3 text-[13px] text-fg outline-none focus:border-accent-line"
        />
      </label>
      <div className="mb-4">
        <span className="mb-1.5 block text-[12.5px] font-medium text-fg-2">{t("接口类型")}</span>
        <Select value={protocol} onChange={setProtocol} options={protocols().map((x) => ({ value: x.id, label: protocolLabel(x.id) }))} width={392} />
      </div>
      <label className="block">
        <span className="mb-1.5 block text-[12.5px] font-medium text-fg-2">{t("API 地址")}</span>
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://llm.example.com/v1"
          className="h-9 w-full rounded-[10px] border border-line bg-surface px-3 font-mono text-[12.5px] text-fg outline-none focus:border-accent-line"
        />
      </label>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Provider                                                            */
/* ------------------------------------------------------------------ */

/** Request headers, edited locally and saved when a field loses focus. */
function HeadersEditor({ headers, onCommit }: { headers: ProviderConfig["headers"]; onCommit: (headers: ProviderConfig["headers"]) => void }) {
  const [rows, setRows] = useState(headers);
  const commit = (next = rows) => JSON.stringify(next) !== JSON.stringify(headers) && onCommit(next.filter((h) => h.name.trim()));
  const edit = (i: number, patch: Partial<ProviderConfig["headers"][number]>) => setRows((r) => r.map((y, j) => (j === i ? { ...y, ...patch } : y)));
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((h, i) => (
        <div key={i} className="flex gap-1.5">
          <input
            value={h.name}
            onChange={(e) => edit(i, { name: e.target.value })}
            onBlur={() => commit()}
            placeholder={t("名称")}
            className="h-8 w-[180px] rounded-lg border border-line bg-surface px-2.5 font-mono text-[12.5px] text-fg outline-none focus:border-accent-line"
          />
          <input
            value={h.value}
            onChange={(e) => edit(i, { value: e.target.value })}
            onBlur={() => commit()}
            placeholder={t("值，可以用 ${ENV}")}
            className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 font-mono text-[12.5px] text-fg outline-none focus:border-accent-line"
          />
          <IconButton
            aria-label={t("删除请求头")}
            onClick={() => {
              const next = rows.filter((_, j) => j !== i);
              setRows(next);
              commit(next);
            }}
          >
            <Minus />
          </IconButton>
        </div>
      ))}
      <button
        type="button"
        onClick={() => setRows((r) => [...r, { name: "", value: "" }])}
        className="flex items-center gap-1 self-start text-[12.5px] text-fg-3 hover:text-fg"
      >
        <Plus className="size-3.5" />
        {t("添加请求头")}
      </button>
    </div>
  );
}

function ProviderPane({ initial, onClose }: { initial: ProviderConfig; onClose: () => void }) {
  const providers = useSettings((s) => s.providers);
  const saved = providers.find((x) => x.id === initial.id);
  const secrets = useSettings((s) => s.secrets);
  const defaultModel = useAgent().defaultModel;
  const [draft, setDraft] = useState<ProviderConfig>();
  const p = draft ?? initial;
  const [preferred, setPreferred] = useState<string>();
  const [preview, setPreview] = useState(false);
  const [version, setVersion] = useState(0);
  const allHandles = [...providers.filter((x) => x.id !== p.id).flatMap((x) => x.models.map((m) => m.handle)), ...p.models.map((m) => m.handle)];
  const template = templateById(p.templateId);
  const key = p.key.kind === "keychain" && p.key.value !== undefined ? p.key.value : keyText(p);
  const [showKey, setShowKey] = useState(false);
  const [editing, setEditing] = useState<ModelEntry | "new" | null>(null);
  const [managing, setManaging] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const custom = p.templateId === "custom";
  const openLink = (path: string) => void desktop.app.openExternal(`https://${path}`);
  const save = (fn: (item: ProviderConfig) => ProviderConfig) => {
    setVersion((v) => v + 1);
    setDraft((old) => fn(old ?? initial));
  };
  function editKey(value: string) {
    const v = value.trim();
    save((x) => ({
      ...x,
      enabled: x.enabled || !!v,
      key: !value
        ? { kind: "none" }
        : isEnvRef(value)
          ? { kind: "env", name: v.slice(2, -1) }
          : { kind: "keychain", name: draftKeyName(x.id, secrets), masked: "", value },
    }));
  }
  const setConnection = (protocol: Protocol, baseURL: string) => {
    if (protocol !== p.protocol || baseURL.trim() !== p.baseURL.trim()) setShowKey(false);
    save((x) => changeProviderConnection(x, protocol, baseURL));
  };
  const active = preferred ?? defaultModel;
  const dirty = !!draft || !!preferred;
  const canSave =
    dirty &&
    ((p.enabled && p.models.length > 0 && !!p.baseURL.trim() && (p.authentication?.type === "none" || (p.key.kind !== "none" && !!key.trim()))) ||
      (!!saved && (!p.enabled || !p.models.length)));
  const header = (
    <div className="flex items-center gap-3">
      <BrandIcon id={p.icon} size={32} tile />
      <h2 className="min-w-0 truncate text-[18px] font-semibold tracking-[-0.02em] text-fg" title={p.name}>
        {p.name}
      </h2>
      {template.keyUrl && (
        <Tooltip content={t("打开服务商控制台")}>
          <button type="button" onClick={() => openLink(template.keyUrl!)} className="text-fg-3 hover:text-fg" aria-label={t("打开服务商控制台")}>
            <ExternalLink className="size-3.5" />
          </button>
        </Tooltip>
      )}
      <span className="flex-1" />
      {custom && (
        <Tooltip content={t("删除服务商")}>
          <IconButton
            aria-label={t("删除 {name}", { name: p.name })}
            onClick={() => {
              if (!saved) return onClose();
              save((x) => ({ ...x, enabled: false }));
              setPreview(true);
            }}
          >
            <Trash2 />
          </IconButton>
        </Tooltip>
      )}
      {!template.unsupported && (
        <Switch checked={p.enabled} onChange={(enabled) => void save((x) => ({ ...x, enabled }))} label={t("启用 {name}", { name: p.name })} />
      )}
    </div>
  );

  if (template.unsupported) {
    return (
      <div className="max-w-[720px] px-4 py-5 @min-[560px]/pane:px-10 @min-[560px]/pane:py-8">
        {header}
        <div className="mt-6 flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning/[0.06] px-4 py-3 text-[13px] leading-[1.6] text-fg-2">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
          <div>
            {template.unsupported}
            <span className="ml-1.5 rounded bg-warning/15 px-1 text-[10px] font-semibold text-warning">{t("暂不支持")}</span>
            <div className="text-[12.5px] text-fg-3">{t("现在可以经过 OpenRouter 或公司网关这类 OpenAI 兼容的代理使用。")}</div>
          </div>
        </div>
      </div>
    );
  }

  const enabledModels = p.models;
  const profiles = profilesByModel(enabledModels);

  return (
    <div className="max-w-[720px] px-4 py-5 @min-[560px]/pane:px-10 @min-[560px]/pane:py-8">
      {header}

      <section className="mt-7">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[13px] font-medium text-fg">API Key</span>
          {template.keyUrl && (
            <button type="button" onClick={() => openLink(template.keyUrl!)} className="text-[12px] text-accent hover:underline">
              {t("获取密钥")}
            </button>
          )}
        </div>
        <div className="flex gap-2">
          <div className="relative min-w-0 flex-1">
            <input
              type={showKey || isEnvRef(key) ? "text" : "password"}
              value={key}
              disabled={p.authentication?.type === "none"}
              onChange={(e) => editKey(e.target.value)}
              onFocus={(e) => {
                if ((p.key.kind === "keychain" && !p.key.value) || p.key.kind === "inline" || p.key.kind === "helper") e.target.select();
              }}
              placeholder={p.authentication?.type === "none" ? t("已明确选择无认证") : t("${环境变量名} 或 API Key")}
              className="h-10 w-full rounded-[10px] border border-line bg-surface pl-3 pr-10 font-mono text-[13px] text-fg outline-none transition-colors focus:border-accent-line focus:bg-canvas"
            />
            {!isEnvRef(key) && (
              <IconButton size="sm" className="absolute right-2 top-1/2 -translate-y-1/2" onClick={() => setShowKey((v) => !v)} aria-label={t("显示密钥")}>
                {showKey ? <EyeOff /> : <Eye />}
              </IconButton>
            )}
          </div>
        </div>
        <div className="mt-1.5 flex min-h-[18px] items-center text-[12px]">
          {
            <span className="text-fg-3">
              {p.authentication?.type === "none"
                ? t("这个端点不发送认证头")
                : p.key.kind === "helper"
                  ? t("每次连接时执行所属 profile 的辅助命令，不修改全局凭据")
                  : isEnvRef(key)
                    ? t("从环境变量读取，配置文件里只写这个引用")
                    : t("API Key 存在系统凭据存储里，命令行 eagent 也读得到；也可以填写环境变量引用")}
            </span>
          }
        </div>
      </section>

      <section className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-fg">{t("认证策略")}</span>
        <Select
          value={p.authentication?.type ?? "default"}
          width={230}
          onChange={(type: "default" | "none" | "header") => {
            void save((x) => ({
              ...x,
              ...(type === "none" ? { key: { kind: "none" as const }, enabled: true } : {}),
              authentication: type === "header" ? { type, name: "Authorization", prefix: "Bearer " } : { type },
            }));
          }}
          options={[
            { value: "default", label: t("协议默认") },
            { value: "none", label: t("无认证（本地 / 私有端点）") },
            { value: "header", label: t("自定义认证头") },
          ]}
        />
      </section>
      {p.authentication?.type === "header" && (
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="text-[12px] text-fg-3">
            {t("认证头名称")}
            <input
              key={p.authentication.name}
              defaultValue={p.authentication.name}
              className="mt-1 h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-fg"
              onBlur={(e) => {
                const name = e.target.value.trim();
                if (name)
                  void save((x) => ({
                    ...x,
                    authentication: { type: "header", name, prefix: x.authentication?.type === "header" ? x.authentication.prefix : undefined },
                  }));
              }}
            />
          </label>
          <label className="text-[12px] text-fg-3">
            {t("格式前缀（如 Bearer 加空格）")}
            <input
              key={p.authentication.prefix ?? ""}
              defaultValue={p.authentication.prefix ?? ""}
              className="mt-1 h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-fg"
              onBlur={(e) => {
                const prefix = e.target.value;
                void save((x) => ({
                  ...x,
                  authentication: { type: "header", name: x.authentication?.type === "header" ? x.authentication.name : "Authorization", prefix },
                }));
              }}
            />
          </label>
        </div>
      )}

      <section className="mt-5">
        <div className="mb-2 text-[13px] font-medium text-fg">{t("API 地址")}</div>
        <div className="flex flex-col gap-2 @min-[480px]/pane:flex-row">
          <input
            value={p.baseURL}
            onChange={(e) => setConnection(p.protocol, e.target.value)}
            placeholder="https://api.example.com/v1"
            className="h-10 min-w-0 rounded-[10px] @min-[480px]/pane:flex-1 border border-line bg-surface px-3 font-mono text-[13px] text-fg outline-none transition-colors focus:border-accent-line focus:bg-canvas"
          />
          <select
            value={p.protocol}
            onChange={(e) => setConnection(e.target.value as Protocol, p.baseURL)}
            className="h-10 w-full rounded-[10px] @min-[480px]/pane:w-[160px] border border-line bg-surface px-2.5 text-[12.5px] text-fg outline-none focus:border-accent-line"
            title={t("接口类型")}
          >
            {protocols().map((x) => (
              <option key={x.id} value={x.id}>
                {protocolLabel(x.id)}
              </option>
            ))}
          </select>
        </div>
        <div className="mt-1.5 flex items-center gap-2 text-[12px] text-fg-3">
          <span className="truncate font-mono text-[11.5px]">
            {p.baseURL.replace(/\/+$/, "")}
            {requestPath(p.protocol, p.models[0]?.model ?? "{model}")}
          </span>
          {template.endpoints?.map((e) =>
            e.baseURL === p.baseURL ? null : (
              <button key={e.label} type="button" onClick={() => setConnection(e.protocol, e.baseURL)} className="shrink-0 text-accent hover:underline">
                {t("改用{name}接口", { name: e.label })}
              </button>
            ),
          )}
        </div>
        <p className="mt-2 text-[12px] leading-relaxed text-fg-3">{t("更换地址或协议后，请为这个连接重新填写 API Key；无认证端点可在认证策略中明确选择。")}</p>
      </section>

      <section className="mt-7">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-[13px] font-medium text-fg">{t("模型")}</span>
          <span className="tabular rounded-md bg-surface-2 px-1.5 text-[11px] leading-[18px] text-fg-3">{enabledModels.length}</span>
        </div>
        {enabledModels.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-[12.5px] text-fg-3">
            {t("从服务商获取可用模型，或手动输入模型 ID")}
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-line">
            {groupByFamily(enabledModels).map(([family, items]) => (
              <div key={family}>
                <div className="border-b border-line bg-surface/60 px-3.5 py-1.5 text-[11.5px] font-medium text-fg-3">{family}</div>
                {items.map((m) => {
                  const isDefault = active === m.handle;
                  const shared = profiles.get(m.model)!.length > 1;
                  const label = modelLabel(m);
                  const actionName = shared ? (m.displayName ? `${label} · ${m.handle}` : m.handle) : label;
                  return (
                    <div
                      key={m.handle}
                      data-model={m.model}
                      className="@container/modelrow flex h-11 items-center gap-2 border-b border-line px-3 last:border-b-0"
                    >
                      <BrandIcon id={modelBrand(m.model) ?? p.icon} size={18} className="shrink-0" />
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="truncate text-[13px] text-fg" title={label === m.model ? m.model : `${label} · ${m.model}`}>
                          {label}
                        </span>
                        {(shared || (!m.displayName && m.handle !== m.model)) && m.handle !== label && (
                          <span className="max-w-[45%] truncate text-[11.5px] text-fg-3" title={m.handle}>
                            {m.handle}
                          </span>
                        )}
                        {isDefault && (
                          <span className="shrink-0 rounded-[5px] bg-accent-soft px-1.5 text-[10.5px] leading-[18px] text-accent">{t("默认")}</span>
                        )}
                      </div>
                      <ModelTest
                        key={version}
                        p={p}
                        saved={saved}
                        m={m}
                        accept={(updated) =>
                          setDraft((old) => {
                            const x = old ?? initial;
                            return { ...x, models: x.models.map((y) => (y.handle === m.handle ? updated : y)) };
                          })
                        }
                      />
                      <div className="flex shrink-0 items-center gap-0.5">
                        {isDefault ? (
                          <span aria-hidden="true" className="size-6" />
                        ) : (
                          <Tooltip content={t("设为默认模型")}>
                            <IconButton size="sm" aria-label={t("把 {name} 设为默认模型", { name: actionName })} onClick={() => setPreferred(m.handle)}>
                              <Star />
                            </IconButton>
                          </Tooltip>
                        )}
                        <Tooltip content={t("编辑")}>
                          <IconButton size="sm" aria-label={t("编辑 {name}", { name: actionName })} onClick={() => setEditing(m)}>
                            <Settings2 />
                          </IconButton>
                        </Tooltip>
                        <Tooltip content={t("移除")}>
                          <IconButton
                            size="sm"
                            aria-label={t("移除 {name}", { name: actionName })}
                            onClick={() => void save((x) => ({ ...x, models: x.models.filter((y) => y.handle !== m.handle) }))}
                          >
                            <Minus />
                          </IconButton>
                        </Tooltip>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
        <div className="mt-3 flex gap-2">
          <Button variant="secondary" onClick={() => setManaging(true)}>
            {t("获取模型")}
          </Button>
          <Button variant="ghost" onClick={() => setEditing("new")}>
            <Plus />
            {t("手动添加")}
          </Button>
        </div>
      </section>

      <section className="mt-8 border-t border-line pt-5">
        <button type="button" onClick={() => setAdvanced((v) => !v)} className="flex items-center gap-1 text-[13px] text-fg-2 hover:text-fg">
          <ChevronRight className={cn("size-3.5 transition-transform", advanced && "rotate-90")} />
          {t("高级设置")}
        </button>
        {advanced && (
          <div className="mt-4 flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-[13px] text-fg">{t("保存位置")}</div>
                <div className="mt-0.5 text-[12px] text-fg-3">{t("这个服务商的配置写进哪份 settings.json")}</div>
              </div>
              {saved ? (
                <span className="text-xs text-fg-2">
                  {scopeLabel(p.scope)} · {SCOPE_FILE[p.scope]}
                </span>
              ) : (
                <Select
                  value={p.scope}
                  onChange={(scope: WriteScope) => void save((x) => ({ ...x, scope }))}
                  options={WRITE_SCOPES.map((s) => ({ value: s, label: `${scopeLabel(s)} · ${SCOPE_FILE[s]}` }))}
                  width={300}
                />
              )}
            </div>
            <div>
              <div className="mb-1.5 text-[13px] text-fg">{t("自定义请求头")}</div>
              <p className="mb-2 text-[12px] text-fg-3">{t("只用于非认证字段。认证头统一引用上方的一个 API Key。")}</p>
              <HeadersEditor headers={p.headers} onCommit={(headers) => void save((x) => ({ ...x, headers }))} />
            </div>
            {p.authentication?.type !== "none" && (
              <label className="block text-[13px] text-fg">
                {t("API Key 辅助命令")}
                <input
                  defaultValue={p.key.kind === "helper" && p.key.command !== "[redacted]" ? p.key.command : ""}
                  placeholder={p.key.kind === "helper" ? t("已配置，留空保留；输入新命令替换") : t("可选，如 vault read …（替代环境引用或安全存储来源）")}
                  className="mt-2 h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-[12px]"
                  onBlur={(e) => {
                    const command = e.target.value.trim();
                    if (command) {
                      void save((x) => ({ ...x, key: { kind: "helper", command } }));
                    }
                  }}
                />
              </label>
            )}
          </div>
        )}
      </section>

      {editing && (
        <ModelDialog
          entry={editing === "new" ? null : editing}
          existing={allHandles}
          onClose={() => setEditing(null)}
          onSave={(m) => {
            void save((x) => ({
              ...x,
              enabled: true,
              models: editing === "new" ? [...x.models, m] : x.models.map((y) => (y.handle === editing.handle ? m : y)),
            }));
            setEditing(null);
          }}
        />
      )}
      {managing && (
        <DiscoverDialog
          p={p}
          saved={saved}
          existing={allHandles}
          onClose={() => setManaging(false)}
          onManual={() => {
            setManaging(false);
            setEditing("new");
          }}
          onChoose={(models) => {
            save((x) => ({ ...x, enabled: true, models }));
            setManaging(false);
          }}
        />
      )}
      {preview && (
        <SaveDialog
          draft={p}
          preferred={preferred}
          onClose={() => setPreview(false)}
          onSaved={() => {
            setPreview(false);
            setDraft(undefined);
            setPreferred(undefined);
            setVersion((n) => n + 1);
            setShowKey(false);
            if (!p.enabled || !p.models.length) onClose();
          }}
        />
      )}
      {dirty && (
        <div className="sticky bottom-0 mt-6 flex flex-wrap items-center gap-2 border-t border-line bg-canvas py-3">
          <span className="mr-auto text-xs text-fg-3">
            {scopeLabel(p.scope)} · {t("未保存")}
          </span>
          <Button
            variant="ghost"
            onClick={() => {
              setDraft(undefined);
              setPreferred(undefined);
              setVersion((n) => n + 1);
              setShowKey(false);
              setAdvanced(false);
            }}
          >
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={!canSave} onClick={() => setPreview(true)}>
            {t("预览并保存")}
          </Button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export function ModelsPage() {
  const providers = useSettings((s) => s.providers);
  const scope = useSettings((s) => s.writeScope);
  const [custom, setCustom] = useState<ProviderConfig>();
  const defaultModel = useAgent().defaultModel;
  const [selected, setSelected] = useState("defaults");
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const container = useRef<HTMLDivElement>(null);

  // The app sidebar is resizable. Use the space left for this page.
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const resize = () => {
      const narrow = el.clientWidth < 680;
      setCompact(narrow);
      if (!narrow) setPickerOpen(false);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const selectProvider = (id: string) => {
    setSelected(id);
    setPickerOpen(false);
    setQ("");
  };

  /** Configured providers first (enabled on top), then the remaining templates. */
  const list = useMemo(() => {
    const configured = [...providers, ...(custom && !providers.some((p) => p.id === custom.id) ? [custom] : [])].sort(
      (a, b) => Number(b.enabled) - Number(a.enabled),
    );
    const rest = templates()
      .filter((x) => x.id !== "custom" && !providers.some((p) => p.templateId === x.id))
      .map((x) => ({ ...fromTemplate(x), scope }));
    return [...configured, ...rest.filter((x) => !templateById(x.templateId).unsupported), ...rest.filter((x) => templateById(x.templateId).unsupported)];
  }, [providers, custom, scope]);
  const shown = list.filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));
  const current = list.find((p) => p.id === selected);

  const providerList = (
    <>
      <div className="p-3">
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("搜索服务商")}
            className="h-8 w-full rounded-[9px] border border-line bg-surface pl-8 pr-2 text-[12.5px] text-fg outline-none focus:border-accent-line"
          />
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!q && (
          <button
            type="button"
            onClick={() => selectProvider("defaults")}
            className={cn(
              "mb-2 flex h-11 w-full items-center gap-2.5 rounded-[10px] px-2 text-left transition-colors",
              selected === "defaults" ? "bg-fg/[0.07]" : "hover:bg-fg/[0.04]",
            )}
          >
            <span className="flex size-7 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Star className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-fg">{t("默认模型")}</span>
              <span className="block truncate text-[11px] text-fg-3">{modelById(defaultModel).label}</span>
            </span>
          </button>
        )}
        {shown.map((p) => {
          const unsupported = !!templateById(p.templateId).unsupported;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => selectProvider(p.id)}
              className={cn(
                "flex h-10 w-full items-center gap-2.5 rounded-[10px] px-2 text-left transition-colors",
                selected === p.id ? "bg-fg/[0.07]" : "hover:bg-fg/[0.04]",
              )}
            >
              <BrandIcon id={p.icon} size={24} tile className={cn(!p.enabled && "opacity-70")} />
              <span className={cn("min-w-0 flex-1 truncate text-[13px]", p.enabled ? "text-fg" : "text-fg-2")}>{p.name}</span>
              {p.enabled && p.models.length > 0 && (
                <span className="rounded-[5px] bg-success/12 px-1.5 text-[10px] font-semibold leading-[16px] text-success">ON</span>
              )}
              {unsupported && <span className="text-[10.5px] text-fg-4">{t("不支持")}</span>}
            </button>
          );
        })}
      </div>
      <div className="border-t border-line p-2.5">
        <Button
          variant="ghost"
          className="w-full"
          onClick={() => {
            setPickerOpen(false);
            setAdding(true);
          }}
        >
          <Plus />
          {t("添加服务商")}
        </Button>
      </div>
    </>
  );

  return (
    <div ref={container} className="@container/modelpage flex h-full">
      {!compact && <aside className="flex w-[208px] shrink-0 flex-col border-r border-line @min-[830px]/modelpage:w-[248px]">{providerList}</aside>}
      <div className="flex min-w-0 flex-1 flex-col">
        {compact && (
          <div className="border-b border-line px-4 py-2">
            <Popover.Root open={pickerOpen} onOpenChange={setPickerOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="flex h-9 w-full items-center gap-2 rounded-lg border border-line bg-surface px-3 text-[13px] text-fg hover:border-line-strong"
                >
                  {current ? <BrandIcon id={current.icon} size={16} /> : <Star className="size-4 text-accent" />}
                  <span className="min-w-0 flex-1 truncate text-left">{current?.name ?? t("默认模型")}</span>
                  <span className="text-xs text-fg-3">{t("切换服务商")}</span>
                  <ChevronDown className="size-3.5 text-fg-3" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  aria-label={t("切换服务商")}
                  align="start"
                  sideOffset={5}
                  collisionPadding={10}
                  className="pop-in z-[95] flex h-[min(460px,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] flex-col rounded-xl border border-line bg-elevated shadow-pop outline-none"
                >
                  {providerList}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
        )}
        <div className="@container/pane scroll-thin min-h-0 flex-1 overflow-y-auto">
          {current ? (
            <ProviderPane
              key={current.id}
              initial={current}
              onClose={() => {
                setSelected("defaults");
                setCustom(undefined);
              }}
            />
          ) : (
            <DefaultsPane onAdd={() => setAdding(true)} />
          )}
        </div>
      </div>

      {adding && (
        <AddProviderDialog
          onClose={() => setAdding(false)}
          onAdd={(name, protocol, baseURL) => {
            const id = availableHandle(
              `custom-${keyName(name)}`,
              list.map((p) => p.id),
            );
            setCustom({ id, templateId: "custom", name, icon: null, protocol, baseURL, key: { kind: "none" }, enabled: true, headers: [], models: [], scope });
            setSelected(id);
            setAdding(false);
          }}
        />
      )}
    </div>
  );
}
