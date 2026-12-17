import { app } from "electron";
import { type Language, type Locale, localeFromSystem, resolveLocale, setLocale } from "../shared/i18n";

/**
 * The interface language the system asks for: the system's preferred
 * languages, or the `--lang` switch when the app was started with one.
 * The switch also sets Chromium's own language; tests use it to pin the
 * language whatever the machine's.
 */
export function systemLocale(): Locale {
  const lang = app.commandLine.getSwitchValue("lang");
  return localeFromSystem(lang ? [lang] : app.getPreferredSystemLanguages());
}

/** Use the language preference for the text the main process shows: menus, dialogs, and messages. */
export function applyLanguage(language: Language): Locale {
  const locale = resolveLocale(language, systemLocale());
  setLocale(locale);
  return locale;
}
