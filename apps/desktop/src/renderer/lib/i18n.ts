import { createElement, Fragment, type ReactNode } from "react";
import { type Locale, resolveLocale, setLocale, tParts } from "../../shared/i18n";
import { usePrefs } from "../state/prefs";

let systemLocale: Locale = "zh-CN";

function apply(locale: Locale): void {
  setLocale(locale);
  document.documentElement.lang = locale;
}

/**
 * Use the language preference now and whenever it changes. The listener is
 * registered before React's, so the locale is set before anything renders
 * with it.
 */
export function followLanguage(system: Locale): void {
  systemLocale = system;
  apply(resolveLocale(usePrefs.getState().language, system));
  usePrefs.subscribe((prefs, previous) => {
    if (prefs.language !== previous.language) apply(resolveLocale(prefs.language, systemLocale));
  });
}

/** The interface locale; components keyed on it render again from scratch when it changes. */
export function useLocale(): Locale {
  return usePrefs((s) => resolveLocale(s.language, systemLocale));
}

/** `t` for text with elements in it: `tx("在 {name} 里工作", { name: <b>{name}</b> })`. */
export function tx(source: string, values: Record<string, ReactNode>): ReactNode {
  return tParts(source, values).map((part, i) => createElement(Fragment, { key: i }, part));
}
