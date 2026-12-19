/**
 * Why a model cannot be chosen, for an entry point that words the remedy its
 * own way: a terminal names `--model`, the desktop app opens its model page.
 * - `model_not_configured`: no profile exists.
 * - `model_selection_required`: several profiles exist and none is selected.
 * - `profile_not_found`: the selected profile ID names no profile.
 */
export type ConfigurationReason = "model_not_configured" | "model_selection_required" | "profile_not_found";

export interface ConfigurationErrorDetails {
  reason?: ConfigurationReason;
  /** Profile IDs that can be selected, in configuration order. Never values. */
  profiles?: string[];
}

/** Configuration errors are safe to display without exposing rejected values. */
export class ConfigurationError extends Error {
  readonly code = "configuration";
  readonly reason?: ConfigurationReason;
  readonly profiles?: string[];
  constructor(
    readonly field: string,
    remedy: string,
    readonly source?: string,
    details: ConfigurationErrorDetails = {},
  ) {
    super(`${field}${source ? ` (${source})` : ""}: ${remedy}`);
    this.name = "ConfigurationError";
    if (details.reason) this.reason = details.reason;
    if (details.profiles) this.profiles = [...details.profiles];
  }
}

/** The structured part of a configuration error, for events and protocol errors. */
export function configurationErrorData(error: ConfigurationError): {
  code: "configuration";
  field: string;
  source?: string;
  reason?: ConfigurationReason;
  profiles?: string[];
} {
  return {
    code: error.code,
    field: error.field,
    ...(error.source ? { source: error.source } : {}),
    ...(error.reason ? { reason: error.reason } : {}),
    ...(error.profiles ? { profiles: [...error.profiles] } : {}),
  };
}

export function configString(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

export function configBoolean(value: string | undefined, field: string): boolean | undefined {
  const text = configString(value)?.toLowerCase();
  if (text === undefined) return undefined;
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  throw new ConfigurationError(field, "expected 1/0, true/false, yes/no, or on/off.");
}

export function configInteger(
  value: string | undefined,
  field: string,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const text = configString(value);
  if (text === undefined) return undefined;
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new ConfigurationError(field, `expected an integer between ${min} and ${max}.`);
  }
  return number;
}

export function configEnum<T extends string>(
  value: string | undefined,
  field: string,
  options: readonly T[],
): T | undefined {
  const text = configString(value);
  if (text === undefined) return undefined;
  if (!options.includes(text as T)) {
    throw new ConfigurationError(field, `expected ${options.join(", ")}.`);
  }
  return text as T;
}

/**
 * Explicit missing references are errors. They must not select another
 * credential. `stored` supplies a key the credential store holds under the
 * same name, for API Key sources; the environment wins over it.
 */
export function resolveEnvironmentReferences(
  value: string,
  env: Readonly<NodeJS.ProcessEnv>,
  field: string,
  stored?: (name: string) => string | undefined,
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const resolved = configString(env[name]) ?? (stored ? configString(stored(name)) : undefined);
    if (resolved === undefined) {
      throw new ConfigurationError(
        field,
        stored
          ? `environment reference ${name} is unset and the credential store has no key named ${name}; set ${name} in the environment, or save the key with "eagent credentials set ${name}".`
          : `environment reference ${name} is unset; set it in the environment the Agent starts with.`,
      );
    }
    return resolved;
  });
}

export function environmentReferences(value: unknown): string[] {
  if (typeof value === "string") {
    return [...value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => match[1]!);
  }
  if (!value || typeof value !== "object") return [];
  return [...new Set(Object.values(value).flatMap(environmentReferences))];
}
