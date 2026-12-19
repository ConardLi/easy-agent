import type { AccentId, Theme } from "./contract";
import { t } from "./i18n";

/** A theme's name, for the settings page and the application menu. */
export function themeLabel(theme: Theme): string {
  return { system: t("跟随系统"), dark: t("深色"), light: t("浅色") }[theme];
}

/** An accent color's name. */
export function accentLabel(accent: AccentId): string {
  return { iris: t("鸢尾"), ember: t("余烬"), jade: t("玉石"), sky: t("晴空"), rose: t("蔷薇"), graphite: t("石墨") }[accent];
}
