import { ChevronDown, CircleCheck, CircleX, Search, TriangleAlert } from "lucide-react";
import { Popover } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import type { ResultOf } from "../../../shared/agent";
import { t, tc } from "../../../shared/i18n";
import { agent, describeError } from "../../agent/client";
import { BrandIcon, modelBrand } from "../../design/BrandIcon";
import { Modal } from "../../design/Overlays";
import { Button, Spinner } from "../../design/primitives";
import { apiKeyEntry, modelEntry, type ModelEntry, type ProviderConfig, templateById } from "../../lib/models";
import { SCOPE_FILE, scopeLabel } from "../../lib/scopes";
import { saveProvider, useSettings } from "../../state/settings";
import { availableHandle, modelsMapFor, profilesByModel, providerPlan, withMetadata } from "./providers";

type Discovered = ResultOf<"models/discover">;
type Probe = ResultOf<"models/probe">;

function statusLabel(status: Discovered["status"] | Probe["chat"]) {
  switch (status) {
    case "ok":
      return t("已验证");
    case "missing":
      return t("请填写 API 地址和密钥，本地服务可选择无认证");
    case "auth":
      return t("认证失败，请检查密钥和访问权限");
    case "unsupported":
      return t("服务不支持这项操作");
    case "timeout":
      return t("连接超时，请检查地址或稍后重试");
    case "protocol":
      return t("响应与所选协议不兼容，请检查接口类型和地址");
    case "empty":
      return t("服务没有返回可用于对话的模型");
    case "cancelled":
      return t("已取消");
    case "network":
      return t("无法连接服务，请检查网络和地址");
    case "skipped":
      return t("未检测");
    case "inconclusive":
      return t("未能确认");
  }
}

function connectionStatus(status: Discovered["status"] | Probe["chat"], p: ProviderConfig) {
  if (status === "missing" && p.key.kind === "env") return t("无法为这个地址读取环境变量。可直接输入密钥试用，或先保存引用再检测。");
  return statusLabel(status);
}

function connection(p: ProviderConfig, saved?: ProviderConfig, handle?: string) {
  const typed = p.key.kind === "keychain" && p.key.value?.trim();
  const apiKey = typed || apiKeyEntry(p.key);
  const savedProfileId =
    !typed && saved && apiKey === apiKeyEntry(saved.key) && saved.models.length
      ? (saved.models.find((m) => m.handle === handle)?.handle ?? saved.models[0].handle)
      : undefined;
  return {
    protocol: p.protocol,
    baseURL: p.baseURL.trim(),
    authentication: p.authentication,
    apiKey,
    headers: Object.fromEntries(p.headers.filter((h) => h.name.trim()).map((h) => [h.name.trim(), h.value])),
    ...(savedProfileId ? { savedProfileId } : {}),
  };
}

function incomplete(p: ProviderConfig) {
  return !p.baseURL.trim() || (p.authentication?.type !== "none" && p.key.kind === "none");
}

export function DiscoverDialog({
  p,
  saved,
  existing,
  onClose,
  onManual,
  onChoose,
}: {
  p: ProviderConfig;
  saved?: ProviderConfig;
  existing: string[];
  onClose: () => void;
  onManual: () => void;
  onChoose: (models: ModelEntry[]) => void;
}) {
  const workspace = useSettings((s) => s.workspaceId)!;
  const [result, setResult] = useState<{ status: Discovered["status"]; models: (Discovered["models"][number] | { id: string })[] }>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState(p.models);
  const catalog = templateById(p.templateId).catalog;
  useEffect(() => {
    let active = true;
    let waiting = false;
    const operationId = crypto.randomUUID();
    setResult(undefined);
    setError("");
    const load = async () => {
      if (incomplete(p)) return setError(statusLabel("missing"));
      if (p.key.kind === "helper") {
        if (!saved || saved.key !== p.key || !saved.models.length) return setError(t("请先保存辅助命令，再获取模型"));
        const list = await agent.call(workspace, "models/list", { model: saved.models[0].handle });
        const models = list.models.map((id) => ({ id }));
        if (active) setResult({ status: models.length ? "ok" : "empty", models });
        return;
      }
      waiting = true;
      const next = await agent.call(workspace, "models/discover", { connection: connection(p, saved), operationId });
      waiting = false;
      if (active) setResult(next);
    };
    void load().catch((e) => {
      if (active) setError(describeError(e));
    });
    return () => {
      active = false;
      if (waiting) void agent.call(workspace, "models/cancel", { operationId }).catch(() => {});
    };
  }, [workspace, p, saved, retry]);
  const selected = new Set(selection.map((m) => m.model));
  const known = new Map(catalog.map((m) => [m.model, m]));
  const source =
    result?.status === "ok"
      ? result.models.map((item) => {
          const entry = known.get(item.id) ?? modelEntry(item.id, item.id);
          return "metadata" in item ? withMetadata({ ...entry, discovery: { declared: item.declared } }, item.metadata) : entry;
        })
      : catalog;
  const originals = profilesByModel(p.models);
  const list = source.filter((m) =>
    [m.model, m.catalogName, ...(originals.get(m.model) ?? []).flatMap((x) => [x.displayName, x.handle])].some((s) =>
      s?.toLowerCase().includes(query.toLowerCase()),
    ),
  );
  const add = (items: ModelEntry[]) => {
    const taken = new Set([...existing, ...selection.map((m) => m.handle)]);
    // The picker has one checkbox per upstream ID. Toggling it back on
    // must restore every profile that shared that ID, including overrides.
    setSelection([
      ...selection,
      ...items
        .filter((m) => !selected.has(m.model))
        .flatMap((m) => {
          const original = originals.get(m.model);
          if (original) return original;
          const handle = availableHandle(m.handle, taken);
          taken.add(handle);
          return { ...m, handle };
        }),
    ]);
  };
  const accept = () => {
    const declared = new Map(result?.models.map((m) => [m.id, "declared" in m ? m.declared : undefined]));
    onChoose(
      selection.map((m) => {
        const fields = declared.get(m.model);
        if (!fields || !Object.keys(fields).length || m.discovery?.declared === fields) return m;
        return { ...m, metadata: undefined, discovery: { ...m.discovery, declared: fields } };
      }),
    );
  };
  const failure =
    error || (result && result.status !== "ok" ? (result.status === "unsupported" ? t("服务不支持获取模型列表") : connectionStatus(result.status, p)) : "");
  const loading = !error && !result;
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      width={560}
      title={t("{name} 的模型", { name: p.name })}
      footer={
        <>
          <Button variant="ghost" onClick={onManual}>
            {t("手动输入模型 ID")}
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={loading} onClick={accept}>
            {t("完成")}
          </Button>
        </>
      }
    >
      {loading ? (
        <div role="status" className="flex h-36 items-center justify-center gap-2 text-[13px] text-fg-3">
          <Spinner />
          {t("正在获取模型列表")}
        </div>
      ) : (
        <>
          {failure && (
            <div className="mb-3 flex items-center gap-2 rounded-lg bg-warning/10 px-3 py-2 text-xs text-fg">
              <div className="flex-1" role="alert">
                {failure}
                {catalog.length > 0 && <p className="mt-1 text-fg-2">{t("以下为内置目录，服务商可用性待确认")}</p>}
              </div>
              <Button variant="ghost" size="sm" onClick={() => setRetry((n) => n + 1)}>
                {t("重试")}
              </Button>
            </div>
          )}
          {source.length > 0 && (
            <>
              <div className="mb-3 flex items-center gap-2">
                <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-line bg-surface px-3">
                  <Search className="size-3.5 text-fg-3" />
                  <input
                    aria-label={t("搜索模型")}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("搜索模型")}
                    className="h-9 min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none"
                  />
                </label>
                <Button variant="ghost" disabled={!list.some((m) => !selected.has(m.model))} onClick={() => add(list)}>
                  {t("全部添加")}
                </Button>
              </div>
              <p className="mb-2 text-xs text-fg-3">{t("显示 {count} 个模型，已选 {selected} 个", { count: list.length, selected: selected.size })}</p>
              <div className="divide-y divide-line rounded-xl border border-line">
                {list.map((m) => {
                  const checked = selected.has(m.model);
                  const names = originals
                    .get(m.model)
                    ?.map((x) => x.displayName)
                    .filter(Boolean)
                    .join(" · ");
                  const hint = names || m.catalogName;
                  return (
                    <div key={m.model} className="flex items-center gap-3 px-3 py-2.5">
                      <BrandIcon id={modelBrand(m.model) ?? p.icon} size={20} />
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          className="block max-w-full truncate text-left text-[13px] text-fg hover:text-accent"
                          onClick={() => (checked ? setSelection(selection.filter((x) => x.model !== m.model)) : add([m]))}
                        >
                          {names || m.model}
                          {hint && hint !== m.model && <span className="ml-2 text-xs text-fg-3">{names ? m.model : hint}</span>}
                        </button>
                      </div>
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={m.model}
                        className="size-4 cursor-pointer accent-accent"
                        onChange={() => (checked ? setSelection(selection.filter((x) => x.model !== m.model)) : add([m]))}
                      />
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  );
}

export function ModelTest({ p, m, saved, accept }: { p: ProviderConfig; m: ModelEntry; saved?: ProviderConfig; accept: (entry: ModelEntry) => void }) {
  const workspace = useSettings((s) => s.workspaceId)!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [latency, setLatency] = useState<number>();
  const [probe, setProbe] = useState<Probe>();
  const attempt = useRef<string | undefined>(undefined);
  const cancel = () => {
    const operationId = attempt.current;
    attempt.current = undefined;
    if (operationId) void agent.call(workspace, "models/cancel", { operationId }).catch(() => {});
  };
  useEffect(() => cancel, [workspace]);
  async function check() {
    const token = crypto.randomUUID();
    setError("");
    setProbe(undefined);
    setLatency(undefined);
    if (incomplete(p)) return setError(statusLabel("missing"));
    attempt.current = token;
    setBusy(true);
    try {
      const start = performance.now();
      if (p.key.kind === "helper") {
        if (!saved || saved !== p) return setError(t("请先保存辅助命令，再检测模型"));
        const checked = await agent.call(workspace, "models/check", { model: m.handle });
        if (token !== attempt.current) return;
        if (checked.ok) setLatency(checked.latencyMs);
        else setError(checked.error ?? statusLabel("network"));
        return;
      }
      const profile = modelsMapFor([{ ...p, enabled: true, models: [m] }], p.scope)[m.handle]!;
      const result = await agent.call(workspace, "models/probe", { operationId: token, profile: { ...profile, ...connection(p, saved, m.handle) } });
      if (token !== attempt.current) return;
      setProbe(result);
      if (result.chat === "ok") setLatency(Math.round(performance.now() - start));
      if (Object.keys(result.verified).length > 0)
        accept(withMetadata({ ...m, discovery: { ...m.discovery, verified: { ...m.discovery?.verified, ...result.verified } } }, result.metadata));
    } catch (e) {
      if (token === attempt.current) setError(describeError(e));
    } finally {
      if (token === attempt.current) {
        attempt.current = undefined;
        setBusy(false);
      }
    }
  }
  return (
    <div className="flex shrink-0 items-center gap-1 text-xs">
      <ModelCheckResult provider={p} model={m.model} error={error} latency={latency} probe={probe} />
      <button
        type="button"
        title={t("只检测当前模型。会发送少量请求，不会运行工具。")}
        className="flex h-7 items-center gap-1 rounded-md px-2 font-medium text-fg-2 transition-colors hover:bg-surface-2 hover:text-accent"
        onClick={() => {
          if (busy) {
            cancel();
            setBusy(false);
          } else void check();
        }}
      >
        {busy ? (
          <>
            <Spinner />
            {t("取消")}
          </>
        ) : (
          t("检测")
        )}
      </button>
    </div>
  );
}

function ModelCheckResult({
  provider,
  model,
  error,
  latency,
  probe,
}: {
  provider: ProviderConfig;
  model: string;
  error: string;
  latency?: number;
  probe?: Probe;
}) {
  if (!error && !probe && latency === undefined) return null;
  const failed = error || (probe && probe.chat !== "ok" ? connectionStatus(probe.chat, provider) : "");
  const limited = probe && (probe.tools !== "ok" || probe.forcedTools !== "ok");
  const label = latency !== undefined ? t("连接正常 · {latency}ms", { latency }) : t("连接失败");
  const tone = failed ? "text-danger" : limited ? "text-warning" : "text-success";
  const Icon = failed ? CircleX : limited ? TriangleAlert : CircleCheck;
  return (
    <div role="status">
      <Popover.Root>
        <Popover.Trigger asChild>
          <button type="button" aria-label={label} title={label} className={`flex h-7 items-center gap-1 rounded-md px-1 hover:bg-surface-2 ${tone}`}>
            <Icon className="size-3.5" />
            <span className="hidden @min-[440px]/modelrow:inline">{label}</span>
            <ChevronDown className="size-3" />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            aria-label={label}
            align="end"
            sideOffset={6}
            collisionPadding={12}
            className="pop-in z-[95] w-72 space-y-2 rounded-xl border border-line bg-elevated p-3 text-xs text-fg shadow-pop outline-none"
          >
            <p className="break-all font-medium">{model}</p>
            {failed ? (
              <p role="alert" className="break-words text-danger">
                {failed}
              </p>
            ) : (
              <p className={tone}>{label}</p>
            )}
            {!failed && probe && <ProbeDetails probe={probe} provider={provider} />}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}

function ProbeDetails({ probe, provider }: { probe: Probe; provider: ProviderConfig }) {
  const checks = [
    [t("对话"), probe.chat],
    [tc("工具调用", "capability"), probe.tools],
    [t("指定工具调用"), probe.forcedTools],
  ] as const;
  return (
    <>
      {checks.map(([title, state]) => (
        <div key={title} className="flex flex-wrap justify-between gap-1">
          <span className="text-fg-3">{title}</span>
          <span className={state === "ok" ? "text-success" : "text-fg-2"}>{connectionStatus(state, provider)}</span>
        </div>
      ))}
      {probe.tools !== "ok" && <p className="text-warning">{t("可以对话，工具调用尚未通过检测。")}</p>}
      {probe.tools === "ok" && probe.forcedTools !== "ok" && (
        <p className="text-warning">{t("普通工具可用。指定工具调用未通过检测，自动审核可能需要手动确认。")}</p>
      )}
    </>
  );
}

export function SaveDialog({ draft, preferred, onClose, onSaved }: { draft: ProviderConfig; preferred?: string; onClose: () => void; onSaved: () => void }) {
  const { config, providers, workspaceId } = useSettings();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const plan = providerPlan(config!, providers, draft, preferred);
  const commit = async () => {
    setBusy(true);
    try {
      await saveProvider(workspaceId!, draft, plan);
      onSaved();
    } catch (e) {
      setError(describeError(e));
      setBusy(false);
    }
  };
  const changes = [
    [t("新增"), plan.add],
    [t("更新"), plan.update],
    [t("移除"), plan.remove],
  ] as const;
  return (
    <Modal
      open
      width={500}
      title={t("确认模型配置")}
      onOpenChange={(v) => !v && !busy && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={busy || !!plan.blocked} onClick={() => void commit()}>
            {busy && <Spinner />}
            {t("确认保存")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px] text-fg">
        <p>
          {scopeLabel(plan.scope)} · <span className="font-mono text-xs">{SCOPE_FILE[plan.scope]}</span>
        </p>
        {changes.map(
          ([name, ids]) =>
            ids.length > 0 && (
              <div key={name}>
                <div className="mb-1 text-xs text-fg-3">{name}</div>
                {ids.map((id) => (
                  <p className="break-all font-mono text-xs" key={id}>
                    {plan.profiles[id]?.displayName && <span className="font-sans">{plan.profiles[id].displayName} · </span>}
                    {id}
                    {plan.profiles[id]?.model && plan.profiles[id].model !== id && ` · ${plan.profiles[id].model}`}
                  </p>
                ))}
              </div>
            ),
        )}
        {plan.blocked ? (
          <p role="alert" className="text-warning">
            {plan.blocked}
          </p>
        ) : (
          <p className="border-t border-line pt-3">
            {plan.beforeDefault === plan.afterDefault
              ? t("默认模型保持不变 · {model}", { model: plan.beforeDefault || t("未设置") })
              : t("默认模型将从 {from} 改为 {to}", { from: plan.beforeDefault || t("未设置"), to: plan.afterDefault || t("未设置") })}
          </p>
        )}
        {!plan.blocked && plan.defaultModel && plan.afterDefault !== plan.defaultModel && (
          <p className="text-warning">{t("这份配置的默认模型将设为「{model}」。更高优先级的配置仍决定当前工作区的默认模型。", { model: plan.defaultModel })}</p>
        )}
        {error && (
          <p role="alert" className="break-words text-danger">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
