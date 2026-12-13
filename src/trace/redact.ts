/**
 * Redaction of what a `full` request record keeps.
 *
 * A record at `full` holds the request body, the model output, and the raw
 * stream events. Before any of it is written, three passes run over a copy:
 *
 * - Credentials the caller knows: the profile's API key and header values
 *   (and their URL and JSON encodings) are replaced wherever they appear.
 * - Known sensitive fields: a string under a key such as `apiKey`,
 *   `authorization`, `password`, or `token` (see `isSensitiveSettingKey`),
 *   and every header whose name carries credentials.
 * - Known secret formats in free text: provider API keys, cloud access keys,
 *   GitHub and Slack tokens, JSON Web Tokens, `Bearer` credentials, PEM
 *   private keys, and values assigned to a sensitive name (`"password": …`,
 *   `API_KEY=…`).
 *
 * Images and other inline base64 data are replaced by their size and hash.
 *
 * Free text can hold a secret in any shape, so this cannot find all of them:
 * a password typed into a prompt or a key in an unknown format stays as it
 * was. `full` is for debugging; keep it off where that matters.
 */

import { createHash } from "node:crypto";
import { isSensitiveSettingKey, REDACTED } from "../config/redaction.js";

/** Header names whose values are always credentials. */
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
]);

/** Secret formats found in free text. Each match becomes `[redacted:<kind>]`. */
const SECRET_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "api_key", pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { kind: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: "bearer", pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g },
];

/**
 * A sensitive field assigned in text: `"password": "…"` in JSON, `API_KEY=…`
 * in an environment file, `token: …` in YAML. The name stays, the value goes.
 */
const ASSIGNMENT =
  /(["']?)\b([A-Za-z0-9_-]*(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|credentials?))\1(\s*[:=]\s*)(["']?)([^\s"',;}]{4,})\4/gi;

/** Inline data longer than this is replaced by its size and hash when it looks like base64. */
const INLINE_DATA_MIN = 256;
const BASE64 = /^[A-Za-z0-9+/=_-]+$/;

export interface Redaction<T> {
  value: T;
  /** How many values were replaced; 0 when the copy equals the input. */
  redactions: number;
  /** Images and inline data left out. */
  omitted: number;
}

export interface RedactOptions {
  /** Credential values to replace wherever they appear, such as the profile's API key. */
  secrets?: readonly string[];
}

function encodings(secrets: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const secret of secrets ?? []) {
    // Short values would replace ordinary text.
    if (typeof secret !== "string" || secret.length < 8) continue;
    out.add(secret);
    out.add(encodeURIComponent(secret));
    out.add(JSON.stringify(secret).slice(1, -1));
  }
  // Longer first, so a value that contains another is replaced whole.
  return [...out].sort((a, b) => b.length - a.length);
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

function placeholder(kind: string, data: string): string {
  return `[omitted ${kind}: ${Buffer.byteLength(data)} bytes, sha256 ${digest(data)}]`;
}

class Redactor {
  redactions = 0;
  omitted = 0;
  readonly #secrets: string[];

  constructor(options: RedactOptions) {
    this.#secrets = encodings(options.secrets);
  }

  text(value: string): string {
    let out = value;
    for (const secret of this.#secrets) {
      if (!out.includes(secret)) continue;
      const parts = out.split(secret);
      this.redactions += parts.length - 1;
      out = parts.join(REDACTED);
    }
    ASSIGNMENT.lastIndex = 0;
    if (ASSIGNMENT.test(out)) {
      ASSIGNMENT.lastIndex = 0;
      out = out.replace(ASSIGNMENT, (_match, q: string, name: string, separator: string, vq: string, value: string) => {
        if (value.startsWith("[redacted")) return _match;
        this.redactions++;
        return `${q}${name}${q}${separator}${vq}${REDACTED}${vq}`;
      });
    }
    for (const { kind, pattern } of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      if (!pattern.test(out)) continue;
      pattern.lastIndex = 0;
      out = out.replace(pattern, (_match, scheme: unknown) => {
        this.redactions++;
        return typeof scheme === "string" && kind === "bearer" ? `${scheme} [redacted]` : `[redacted:${kind}]`;
      });
    }
    return out;
  }

  /** A data URL or a base64 payload under a `data` key. */
  #inline(key: string, value: string): string | null {
    if (value.length < INLINE_DATA_MIN) return null;
    const dataUrl = /^data:([\w.+-]+\/[\w.+-]+)?(;[^,]*)?;base64,/.exec(value);
    if (dataUrl) {
      this.omitted++;
      return placeholder(dataUrl[1] ?? "data", value);
    }
    if ((key === "data" || key === "bytes") && BASE64.test(value)) {
      this.omitted++;
      return placeholder("data", value);
    }
    return null;
  }

  value(value: unknown, key: string, depth: number): unknown {
    if (typeof value === "string") {
      if (key && isSensitiveSettingKey(key) && value.length > 0) {
        this.redactions++;
        return REDACTED;
      }
      return this.#inline(key, value) ?? this.text(value);
    }
    if (depth > 64 || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => this.value(item, "", depth + 1));
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      out[childKey] = this.value(child, childKey, depth + 1);
    }
    return out;
  }
}

/** A redacted copy of `value`, which must be JSON data. */
export function redactValue<T>(value: T, options: RedactOptions = {}): Redaction<T> {
  const redactor = new Redactor(options);
  const out = redactor.value(value, "", 0) as T;
  return { value: out, redactions: redactor.redactions, omitted: redactor.omitted };
}

/** A redacted copy of free text. */
export function redactText(text: string, options: RedactOptions = {}): Redaction<string> {
  const redactor = new Redactor(options);
  return { value: redactor.text(text), redactions: redactor.redactions, omitted: 0 };
}

/**
 * Request headers as a record keeps them: credential headers, and every
 * header the profile adds (custom headers usually carry credentials), keep
 * their names with the value redacted.
 */
export function redactHeaders(
  headers: Readonly<Record<string, string | undefined>>,
  profileHeaders: Readonly<Record<string, string>> = {},
  options: RedactOptions = {},
): Redaction<Record<string, string>> {
  const custom = new Set(Object.keys(profileHeaders).map((name) => name.toLowerCase()));
  const redactor = new Redactor(options);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (CREDENTIAL_HEADERS.has(lower) || custom.has(lower) || isSensitiveSettingKey(name)) {
      redactor.redactions++;
      out[name] = REDACTED;
    } else {
      out[name] = redactor.text(value);
    }
  }
  return { value: out, redactions: redactor.redactions, omitted: 0 };
}

/** An endpoint as a record keeps it: origin and path; query values are redacted. */
export function redactEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    const query = [...parsed.searchParams.keys()].map((key) => `${key}=${REDACTED}`).join("&");
    return `${parsed.origin}${parsed.pathname}${query ? `?${query}` : ""}`;
  } catch {
    return "[invalid URL]";
  }
}

/** The credential values of a model profile, for `RedactOptions.secrets`. */
export function profileSecrets(profile: { apiKey?: string; headers?: Readonly<Record<string, string>> }): string[] {
  return [profile.apiKey, ...Object.values(profile.headers ?? {})].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}
