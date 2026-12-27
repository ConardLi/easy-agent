import type { EffectiveModelMetadata, ModelProfileConfig } from "eagent/sdk";
import { Search } from "lucide-react";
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
import { availableHandle, modelsMapFor, providerPlan, withMetadata } from "./providers";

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

function sourceLabel(source: string) {
  switch (source) {
    case "catalog":
      return t("内置目录");
    case "profile":
      return t("手动覆盖");
    case "verified":
      return t("已验证");
    case "provider":
      return t("服务商声明");
    case "estimate":
      return t("估算");
    default:
      return t("未知");
  }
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

/** Never send credentials to the local metadata query. */
export function modelFacts(workspace: string, p: ProviderConfig, m: ModelEntry) {
  const profile: ModelProfileConfig = {
    model: m.model,
    protocol: p.protocol,
    baseURL: p.baseURL.trim() || undefined,
    discovery: m.discovery,
    capabilities: m.capabilityOverrides,
    ...(m.maxOutput ? { maxTokens: m.maxOutput } : {}),
  };
  return agent.call(workspace, "models/metadata", { profile });
}

export function ModelFacts({ provider: p, entry: m }: { provider: ProviderConfig; entry: ModelEntry }) {
  const workspace = useSettings((s) => s.workspaceId)!;
  const [value, setValue] = useState<EffectiveModelMetadata | undefined>(m.metadata);
  useEffect(() => {
    let active = true;
    setValue(m.metadata);
    if (!m.metadata)
      void modelFacts(workspace, p, m)
        .then((metadata) => {
          if (active) setValue(metadata);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [workspace, m, p.protocol, p.baseURL]);
  if (!value) return <span className="text-xs text-fg-3">{t("未知")}</span>;
  const fields = [
    ["contextWindow", t("上下文窗口")],
    ["maxInputTokens", t("输入上限")],
    ["maxOutputTokens", t("输出上限")],
    ["vision", t("视觉")],
    ["reasoning", t("推理")],
    ["tools", tc("工具调用", "capability")],
    ["forcedTools", t("指定工具调用")],
  ] as const;
  return (
    <details className="min-w-0 text-[11.5px] text-fg-3">
      <summary className="cursor-pointer hover:text-fg">
        {t("{tokens} 上下文 · {source}", { tokens: value.contextWindow.toLocaleString(), source: sourceLabel(value.contextWindowSource) })}
        {value.vision && <span className="ml-2 text-success">{t("视觉")}</span>}
        {value.reasoning && <span className="ml-2">{t("推理")}</span>}
        {!value.tools && <span className="ml-2 text-warning">{t("不支持工具")}</span>}
        {value.conflicts?.length > 0 && <span className="ml-2 text-warning">{t("能力声明有差异")}</span>}
      </summary>
      <dl className="mt-2 grid gap-1">
        {fields.map(([field, title]) => {
          const source = value.sources?.[field] ?? "unknown";
          const fact = value[field];
          return (
            <div key={field} className="flex flex-wrap justify-between gap-1">
              <dt>{title}</dt>
              <dd className="text-fg-2">
                {source === "unknown" || fact === undefined ? (
                  t("未知")
                ) : (
                  <>
                    {typeof fact === "number" ? fact.toLocaleString() : fact ? t("支持") : t("不支持")} · {sourceLabel(source)}
                  </>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {value.conflicts?.map((reason) => (
        <p key={reason} className="mt-1 text-warning">
          {reason}
        </p>
      ))}
    </details>
  );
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
  const [result, setResult] = useState<Discovered>();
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
        const models = await Promise.all(list.models.map(async (id) => ({ id, declared: {}, metadata: await modelFacts(workspace, p, modelEntry(id, id)) })));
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
      ? result.models.map(({ id, metadata, declared }) => {
          const entry = known.get(id) ?? modelEntry(id, id);
          return withMetadata({ ...entry, discovery: { declared } }, metadata);
        })
      : catalog;
  const list = source.filter((m) => `${m.model} ${m.name}`.toLowerCase().includes(query.toLowerCase()));
  const add = (items: ModelEntry[]) => {
    const taken = new Set([...existing, ...selection.map((m) => m.handle)]);
    setSelection([
      ...selection,
      ...items
        .filter((m) => !selected.has(m.model))
        .map((m) => {
          const handle = availableHandle(m.handle, taken);
          taken.add(handle);
          return { ...m, handle };
        }),
    ]);
  };
  const accept = () => {
    const declared = new Map(result?.models.map((m) => [m.id, m.declared]));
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
              <p className="mb-2 text-xs text-fg-3">{t("显示 {count} 个模型，已选 {selected} 个", { count: list.length, selected: selection.length })}</p>
              <div className="divide-y divide-line rounded-xl border border-line">
                {list.map((m) => {
                  const checked = selected.has(m.model);
                  return (
                    <div key={m.model} className="flex items-center gap-3 px-3 py-2.5">
                      <BrandIcon id={modelBrand(m.model) ?? p.icon} size={20} />
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          className="block max-w-full truncate text-left text-[13px] text-fg hover:text-accent"
                          onClick={() => (checked ? setSelection(selection.filter((x) => x.model !== m.model)) : add([m]))}
                        >
                          {m.name}
                          {m.name !== m.model && <span className="ml-2 font-mono text-xs text-fg-3">{m.model}</span>}
                        </button>
                        <ModelFacts provider={p} entry={m} />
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
    <div className="mt-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          title={t("只检测当前模型。会发送少量请求，不会运行工具。")}
          className="flex items-center gap-1 font-medium text-accent hover:underline"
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
        {latency !== undefined && (
          <span role="status" className="text-success">
            {t("连接正常 · {latency}ms", { latency })}
          </span>
        )}
        {error && (
          <span role="alert" className="text-danger">
            {error}
          </span>
        )}
      </div>
      {probe && (
        <div role="status" className="mt-1.5">
          {(
            [
              [t("对话"), probe.chat],
              [tc("工具调用", "capability"), probe.tools],
              [t("指定工具调用"), probe.forcedTools],
            ] as const
          ).map(([title, state]) => (
            <div key={title} className="flex flex-wrap justify-between gap-1">
              <span className="text-fg-3">{title}</span>
              <span className={state === "ok" ? "text-success" : "text-fg-2"}>{connectionStatus(state, p)}</span>
            </div>
          ))}
          {probe.chat === "ok" && probe.tools !== "ok" && <p className="mt-1 text-warning">{t("可以对话，工具调用尚未通过检测。")}</p>}
          {probe.tools === "ok" && probe.forcedTools !== "ok" && (
            <p className="mt-1 text-warning">{t("普通工具可用。指定工具调用未通过检测，自动审核可能需要手动确认。")}</p>
          )}
        </div>
      )}
    </div>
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
