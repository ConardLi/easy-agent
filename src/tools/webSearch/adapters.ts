/**
 * WebSearch provider adapters.
 *
 *   - createAdapter → api vs bing selection
 *   - API adapter   → Anthropic server-side `web_search_20250305` tool
 *   - Bing adapter  → Bing HTML scrape (no API key)
 *
 * Both adapters work WITHOUT any third-party key: the API adapter rides on
 * the Anthropic endpoint the agent already uses, and the Bing adapter
 * scrapes public search HTML.
 *
 * Selection:
 *   - the Agent's tools.webSearchBackend (EASY_AGENT_WEB_SEARCH_BACKEND=api|bing) forces a backend
 *   - first-party Anthropic endpoint → API server-side search
 *   - otherwise                      → Bing scrape fallback
 */

import type Anthropic from "@anthropic-ai/sdk";
import he from "he";
import { harnessSetting } from "../../harness/active.js";
import { getAnthropicClientForProfile } from "../../services/api/client.js";
import {
  resolveProfile,
  resolveProfileConfiguration,
  getProfileBaseURL,
} from "../../services/api/providers/profile.js";
import { profileRequestHeaders } from "../../services/api/providers/authentication.js";
import { classifyAPIError } from "../../services/api/errors.js";
import { markMessageSource } from "../../core/messageSources.js";
import { startRequestTrace } from "../../trace/requestTrace.js";
import { profileSecrets } from "../../trace/redact.js";

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}

export interface SearchOptions {
  allowedDomains?: string[];
  blockedDomains?: string[];
  signal?: AbortSignal;
  maxResults?: number;
}

export interface WebSearchAdapter {
  readonly name: string;
  search(query: string, options: SearchOptions): Promise<SearchResult[]>;
}

const DEFAULT_MAX_RESULTS = 10;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Apply allowed/blocked domain filters to a result list. */
export function filterByDomains(results: SearchResult[], options: SearchOptions): SearchResult[] {
  const allowed = options.allowedDomains?.map((d) => d.toLowerCase());
  const blocked = options.blockedDomains?.map((d) => d.toLowerCase());
  return results.filter((r) => {
    const host = hostOf(r.url);
    if (!host) return false;
    if (allowed && allowed.length > 0) {
      if (!allowed.some((d) => host === d || host.endsWith(`.${d}`))) return false;
    }
    if (blocked && blocked.length > 0) {
      if (blocked.some((d) => host === d || host.endsWith(`.${d}`))) return false;
    }
    return true;
  });
}

// ─── Anthropic server-side search (default) ──────────────────────────────
//
// Mirrors ApiSearchAdapter: a secondary message that attaches the
// `web_search_20250305` server tool. The model performs the search server-side
// and the response carries `web_search_tool_result` blocks we read back.

export class AnthropicApiSearchAdapter implements WebSearchAdapter {
  readonly name = "anthropic";
  constructor(private readonly modelHandle?: string) {}

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const profile = await resolveProfile(this.modelHandle ?? "");
    profileRequestHeaders(profile);

    const webSearchTool = {
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 5,
      ...(options.allowedDomains?.length ? { allowed_domains: options.allowedDomains } : {}),
      ...(options.blockedDomains?.length ? { blocked_domains: options.blockedDomains } : {}),
    };

    const body = {
      model: profile.model,
      max_tokens: 2048,
      system: "You are an assistant performing a web search. Use the web_search tool to answer the query.",
      messages: [
        markMessageSource(
          { role: "user" as const, content: `Perform a web search for the query: ${query}` },
          "search_query",
        ),
      ],
      tools: [webSearchTool] as unknown as Anthropic.MessageCreateParamsNonStreaming["tools"],
    };
    const trace = startRequestTrace({ purpose: "webSearch" }, this.modelHandle || undefined);
    trace.sent({
      protocol: profile.protocol,
      model: profile.model,
      system: body.system,
      tools: body.tools as object[],
      messages: body.messages,
      sourceMessages: body.messages,
      body,
      secrets: () => profileSecrets(profile),
      params: {
        maxTokens: body.max_tokens,
        betas: [],
        toolSearch: false,
        promptCaching: false,
        cacheMarkers: 0,
        promptCacheKey: false,
      },
    });
    let response: Anthropic.Message;
    try {
      const client = getAnthropicClientForProfile(profile);
      response = await client.messages.create(body, options.signal ? { signal: options.signal } : undefined);
    } catch (error) {
      trace.fail(classifyAPIError(error));
      throw error;
    }
    trace.complete({
      content: response.content,
      stopReason: response.stop_reason ?? "end_turn",
      usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
    });

    const results: SearchResult[] = [];
    for (const block of response.content as Array<{ type: string; content?: unknown }>) {
      if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
      for (const r of block.content as Array<{ type?: string; title?: string; url?: string }>) {
        if (r.type === "web_search_result" && r.url) {
          results.push({ title: r.title ?? r.url, url: r.url });
        }
      }
    }
    return filterByDomains(results, options);
  }
}

// ─── Bing scrape (fallback, no key) ──────────────────────────────────────
//
// Mirrors BingSearchAdapter: fetch the Bing results page with browser-like
// headers and extract organic results via regex on the `b_algo` blocks.

const BING_TIMEOUT_MS = 30_000;
const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
};

export class BingSearchAdapter implements WebSearchAdapter {
  readonly name = "bing";

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setmkt=en-US`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BING_TIMEOUT_MS);
    options.signal?.addEventListener("abort", () => controller.abort(), { once: true });

    let html: string;
    try {
      const response = await fetch(url, { headers: BROWSER_HEADERS, signal: controller.signal });
      if (!response.ok) throw new Error(`Bing returned ${response.status} ${response.statusText}`);
      html = await response.text();
    } finally {
      clearTimeout(timer);
    }

    return filterByDomains(extractBingResults(html), options);
  }
}

export function extractBingResults(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const algoBlockRegex = /<li\s+class="b_algo"[^>]*>([\s\S]*?)<\/li>/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = algoBlockRegex.exec(html)) !== null) {
    const block = blockMatch[1];
    const linkMatch = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = resolveBingUrl(he.decode(linkMatch[1]));
    if (!url) continue;
    const title = he.decode(linkMatch[2].replace(/<[^>]+>/g, "").trim());
    const snippet = extractBingSnippet(block);
    results.push({ title, url, snippet });
  }
  return results;
}

function extractBingSnippet(block: string): string | undefined {
  const lineclamp = /<p[^>]*class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
  if (lineclamp) return he.decode(lineclamp[1].replace(/<[^>]+>/g, "").trim());
  const captionP = /<div[^>]*class="b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
  if (captionP) return he.decode(captionP[1].replace(/<[^>]+>/g, "").trim());
  return undefined;
}

/**
 * Resolve a Bing redirect URL (bing.com/ck/a?...&u=a1<base64>) to its target,
 * or return undefined for Bing-internal / relative links.
 */
export function resolveBingUrl(rawUrl: string): string | undefined {
  if (rawUrl.startsWith("/") || rawUrl.startsWith("#")) return undefined;
  const uMatch = rawUrl.match(/[?&]u=([a-zA-Z0-9+/_=-]+)/);
  if (uMatch && uMatch[1].length >= 3) {
    const b64 = uMatch[1].slice(2).replace(/-/g, "+").replace(/_/g, "/");
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf-8");
      if (decoded.startsWith("http")) return decoded;
    } catch {
      // not a valid base64 redirect
    }
  }
  if (!rawUrl.includes("bing.com")) return rawUrl;
  return undefined;
}

// ─── Adapter selection ───────────────────────────────────────────────────

function isFirstPartyAnthropic(url: string): boolean {
  try {
    return new URL(url).hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

/**
 * Select a search adapter. `modelHandle` is the active model (so the API
 * adapter rides on the user's configured profile/endpoint). Always returns a
 * usable adapter — no external key required.
 */
export async function createAdapter(modelHandle?: string): Promise<WebSearchAdapter> {
  const override = harnessSetting<"bing" | "api" | undefined>("tools.webSearchBackend");
  if (override === "bing") return new BingSearchAdapter();
  if (override === "api") {
    const profile = await resolveProfileConfiguration(modelHandle ?? "");
    if (profile.protocol !== "anthropic")
      throw new Error(
        "The API search backend requires an Anthropic profile; use EASY_AGENT_WEB_SEARCH_BACKEND=bing for this connection.",
      );
    return new AnthropicApiSearchAdapter(modelHandle);
  }

  if (modelHandle) {
    try {
      const profile = await resolveProfileConfiguration(modelHandle);
      if (profile.protocol === "anthropic" && isFirstPartyAnthropic(getProfileBaseURL(profile))) {
        return new AnthropicApiSearchAdapter(modelHandle);
      }
    } catch {
      // fall through to Bing
    }
  }
  return new BingSearchAdapter();
}

export { DEFAULT_MAX_RESULTS };
