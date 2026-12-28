import type { ProviderConfig } from "./models";

interface Profile {
  model: string;
  displayName?: string;
  source?: string;
  protocol: string;
}

export function modelLabel(profile: Pick<Profile, "model" | "displayName">): string {
  return profile.displayName?.trim() || profile.model;
}

/** Settings can show the current file. Session pickers use only the effective
 * profiles, even when several settings layers define the same handle. */
export function modelChoices(providers: ProviderConfig[], profiles?: Record<string, Profile>, includeDisabled = false) {
  const choices = new Map<string, { profile: Profile; provider?: ProviderConfig }>();
  for (const provider of providers) {
    if (!includeDisabled && !provider.enabled) continue;
    for (const m of provider.models) {
      if (!includeDisabled && !m.enabled) continue;
      if (profiles) {
        const profile = profiles[m.handle];
        if (profile?.source === provider.scope) choices.set(m.handle, { profile, provider });
      } else {
        choices.set(m.handle, { profile: { model: m.model, displayName: m.displayName, protocol: provider.protocol }, provider });
      }
    }
  }
  // Environment and policy profiles may not have an editable provider.
  for (const [id, profile] of Object.entries(profiles ?? {})) {
    if (!choices.has(id)) choices.set(id, { profile });
  }
  const counts = new Map<string, number>();
  for (const { profile } of choices.values()) {
    const name = modelLabel(profile);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Array.from(choices, ([id, { profile, provider }]) => {
    const name = modelLabel(profile);
    const duplicate = counts.get(name)! > 1;
    const label = duplicate && id !== name ? `${name} · ${id}` : name;
    return {
      id,
      model: profile.model,
      name,
      label,
      detail: !duplicate && name === profile.model && id !== name ? id : undefined,
      provider: provider?.name ?? profile.protocol,
      providerId: provider?.id ?? "",
      providerIcon: provider?.icon ?? null,
    };
  });
}

type Choice = ReturnType<typeof modelChoices>[number];

export function matchesModel(item: Choice, query: string): boolean {
  return `${item.label} ${item.model} ${item.id} ${item.provider}`.toLowerCase().includes(query.trim().toLowerCase());
}

/** An ambiguous alias must never silently pick a different profile. */
export function exactModelId(items: Choice[], query: string): string | undefined {
  const matches = items.filter((m) => m.id === query || m.name === query || m.model === query || m.label === query);
  return matches.length === 1 ? matches[0]!.id : undefined;
}
