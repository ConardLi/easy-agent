import { expect, test } from "@playwright/test";
import { exactModelId, matchesModel, modelChoices } from "../../src/renderer/lib/modelChoices";
import { modelEntry, type ProviderConfig } from "../../src/renderer/lib/models";

function provider(scope: ProviderConfig["scope"], displayName?: string): ProviderConfig {
  return {
    id: scope,
    scope,
    templateId: "custom",
    protocol: "anthropic",
    baseURL: "https://example.org",
    name: "Fixture",
    icon: null,
    key: { kind: "none" },
    enabled: true,
    headers: [],
    models: [{ ...modelEntry("work", "ep-123", "Catalog name"), displayName }],
  };
}

test("the picker looks up aliases and both IDs but selects only a profile ID", () => {
  const items = modelChoices([provider("user", "  豆包 Chat  ")]);
  const item = items[0]!;
  expect(item).toMatchObject({ label: "豆包 Chat", id: "work", model: "ep-123" });
  for (const query of ["豆包 Chat", "ep-123", "work"]) {
    expect(matchesModel(item, query.toLowerCase())).toBe(true);
    expect(exactModelId(items, query)).toBe("work");
  }
  expect(matchesModel(item, "Catalog name")).toBe(false);
  expect(modelChoices([provider("user", "  ")])[0]).toMatchObject({ label: "ep-123", detail: "work" });
});

test("only the effective profile is selectable, and duplicate names cannot silently switch the session", () => {
  const profile = { model: "ep-123", protocol: "anthropic", displayName: "写作" };
  const items = modelChoices([provider("user", "shadowed"), provider("local")], {
    work: { ...profile, source: "local" },
    other: { ...profile, model: "ep-456", source: "policy" },
  });
  expect(items.map((m) => m.label)).toEqual(["写作 · work", "写作 · other"]);
  expect(items[0]?.providerId).toBe("local");
  expect(exactModelId(items, "写作")).toBeUndefined();
  expect(exactModelId(items, "写作 · other")).toBe("other");
  expect(exactModelId(items, "ep-123")).toBe("work");
  expect(exactModelId(items, "other")).toBe("other");
  expect(modelChoices([provider("user")], {})).toEqual([]);
});
