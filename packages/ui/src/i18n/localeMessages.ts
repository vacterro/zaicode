import type { Locale } from "@zcode/shared";
import enUS from "./locales/en-US.js";

/**
 * SRC-610:R010 (performance audit H4): `messages.ts` imported all 33 locales
 * statically, so every renderer window (main and resource manager) carried a
 * 15.5 MB chunk and kept 46.7 MB of parsed translations on the heap (one
 * locale: 2.0 MB). The UI shows one locale at a time.
 *
 * en-US is bundled eagerly: it is the fallback while another locale loads.
 * Every other locale is its own chunk, loaded on demand. `messages.ts` keeps
 * the full static map for tests and tools; renderer code must import this
 * module instead, never `messages.ts`.
 */

type LocaleModule = { default: Record<string, string> };

const LOADERS: Record<Exclude<Locale, "en-US">, () => Promise<LocaleModule>> = {
  "ru-RU": () => import("./locales/ru-RU.js"),
  "et-EE": () => import("./locales/et-EE.js"),
  "uk-UA": () => import("./locales/uk-UA.js"),
  "ja-JP": () => import("./locales/ja-JP.js"),
  ded: () => import("./locales/ded.js"),
  "zh-CN": () => import("./locales/zh-CN.js"),
  "de-DE": () => import("./locales/de-DE.js"),
  "fr-FR": () => import("./locales/fr-FR.js"),
  "es-ES": () => import("./locales/es-ES.js"),
  "it-IT": () => import("./locales/it-IT.js"),
  "pt-BR": () => import("./locales/pt-BR.js"),
  "nl-NL": () => import("./locales/nl-NL.js"),
  "pl-PL": () => import("./locales/pl-PL.js"),
  "sv-SE": () => import("./locales/sv-SE.js"),
  "da-DK": () => import("./locales/da-DK.js"),
  "fi-FI": () => import("./locales/fi-FI.js"),
  "nb-NO": () => import("./locales/nb-NO.js"),
  "ko-KR": () => import("./locales/ko-KR.js"),
  "th-TH": () => import("./locales/th-TH.js"),
  "vi-VN": () => import("./locales/vi-VN.js"),
  "ar-SA": () => import("./locales/ar-SA.js"),
  "he-IL": () => import("./locales/he-IL.js"),
  "tr-TR": () => import("./locales/tr-TR.js"),
  "hi-IN": () => import("./locales/hi-IN.js"),
  "id-ID": () => import("./locales/id-ID.js"),
  "el-GR": () => import("./locales/el-GR.js"),
  "cs-CZ": () => import("./locales/cs-CZ.js"),
  "ro-RO": () => import("./locales/ro-RO.js"),
  "hu-HU": () => import("./locales/hu-HU.js"),
  "bg-BG": () => import("./locales/bg-BG.js"),
  "sk-SK": () => import("./locales/sk-SK.js"),
  "hr-HR": () => import("./locales/hr-HR.js"),
};

/** The locale shown while the active one loads, and for an unknown locale. */
export const FALLBACK_LOCALE_MESSAGES: Record<string, string> = enUS;

const loaded = new Map<string, Record<string, string>>([["en-US", enUS]]);
const loading = new Map<string, Promise<Record<string, string>>>();

/** Every locale this module can load, en-US included. */
export function zcodeLoadableLocales(): string[] {
  return ["en-US", ...Object.keys(LOADERS)];
}

/** The messages of a locale that is already loaded, else undefined. Never starts a load. */
export function getLocaleMessages(locale: string): Record<string, string> | undefined {
  return loaded.get(locale);
}

/**
 * Load one locale's messages; resolves at once when loaded. An unknown locale,
 * or a chunk that fails to load, resolves to the en-US fallback, so a caller
 * never renders keys.
 */
export function loadLocaleMessages(locale: string): Promise<Record<string, string>> {
  const ready = loaded.get(locale);
  if (ready) return Promise.resolve(ready);
  const pending = loading.get(locale);
  if (pending) return pending;
  const loader = (LOADERS as Record<string, (() => Promise<LocaleModule>) | undefined>)[locale];
  if (!loader) return Promise.resolve(FALLBACK_LOCALE_MESSAGES);
  const promise = loader()
    .then((module) => {
      loaded.set(locale, module.default);
      return module.default;
    })
    .catch(() => FALLBACK_LOCALE_MESSAGES)
    .finally(() => loading.delete(locale));
  loading.set(locale, promise);
  return promise;
}

const LOCALE_PREFERENCE_KEY = "zcode-locale-preference";

/**
 * Start loading the locale the window will most likely show, as early as the
 * module graph allows: the stored preference, else the browser language. The
 * provider still renders the fallback if it is not ready in time.
 */
function preloadLikelyLocale(): void {
  try {
    if (typeof window === "undefined") return;
    const stored = window.localStorage?.getItem(LOCALE_PREFERENCE_KEY);
    if (stored && stored !== "system") {
      void loadLocaleMessages(stored);
      return;
    }
    const language = typeof navigator !== "undefined" ? navigator.language : "";
    const exact = Object.keys(LOADERS).find((locale) => locale.toLowerCase() === language?.toLowerCase());
    if (exact) void loadLocaleMessages(exact);
  } catch {
    // Storage may be unavailable (sandboxed window, tests): the provider loads on demand.
  }
}

preloadLikelyLocale();
