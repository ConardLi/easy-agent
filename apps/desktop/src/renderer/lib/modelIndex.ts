import { useMemo } from "react";
import { t } from "../../shared/i18n";
import { modelBrand } from "../design/BrandIcon";
import { useSettings } from "../state/settings";
import { useWorkspaces } from "../state/workspaces";
import { modelChoices } from "./modelChoices";
import type { ProviderConfig } from "./models";

export { matchesModel } from "./modelChoices";

function withIcons(choices: ReturnType<typeof modelChoices>) {
  return choices.map((m) => ({ ...m, icon: modelBrand(m.model) ?? m.providerIcon }));
}

export function listModels(providers: ProviderConfig[], includeDisabled = false) {
  return withIcons(modelChoices(providers, undefined, includeDisabled));
}

/** Resolve a stable profile ID. Unknown IDs stay visibly unconfigured. */
export function modelById(id: string) {
  const { config, providers } = useSettings.getState();
  return (
    withIcons(modelChoices(providers, config?.models.profiles, true)).find((m) => m.id === id) ?? {
      id,
      label: id || t("未设置"),
      provider: "—",
      icon: modelBrand(id),
    }
  );
}

/** A rename should be visible in an already open conversation. Never resolve
 * a model against the previous workspace while settings are loading. */
export function useSessionModels() {
  const workspaceId = useWorkspaces((s) => s.activeId);
  const config = useSettings((s) => (s.workspaceId === workspaceId ? s.config?.models : undefined));
  const providers = useSettings((s) => s.providers);
  return useMemo(() => {
    const models = config ? withIcons(modelChoices(providers, config.profiles)) : [];
    const labels = new Map(models.map((m) => [m.id, m.label]));
    return { models, labels, defaultModel: config?.defaultModel };
  }, [config, providers]);
}
