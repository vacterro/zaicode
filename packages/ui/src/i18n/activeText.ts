import { FALLBACK_LOCALE_MESSAGES } from "./localeMessages.js";

/**
 * Text for code that runs outside React (toasts, notifications, watchers).
 * ZCodeIntlProvider publishes the messages it shows; before it mounts, and in
 * tests, the en-US fallback answers. Components must use `useZCodeIntl`: this
 * reads the language once, at call time, and never re-renders anything.
 */
let activeMessages: Record<string, string> = FALLBACK_LOCALE_MESSAGES;

export function setZaicodeActiveMessages(messages: Record<string, string>): void {
  activeMessages = messages;
}

export function zaicodeActiveText(id: string, values?: Record<string, string | number>): string {
  let text = activeMessages[id] ?? FALLBACK_LOCALE_MESSAGES[id] ?? id;
  for (const [key, value] of Object.entries(values ?? {}))
    text = text.replaceAll(`{${key}}`, String(value));
  return text;
}

let activeLocale: string | undefined;

/** Called while the provider renders, so the same pass already formats in the new language. */
export function setZaicodeActiveLocale(locale: string | undefined): void {
  activeLocale = locale === "ded" ? "ru-RU" : locale;
}

/**
 * The language of the window for `toLocaleString`, `toLocaleTimeString` and
 * `Intl.*`. Without it they follow the language of Windows: a Russian window
 * on an English system showed "1:54:11 PM". `undefined` before the provider
 * mounts, which is the system language.
 */
export function uiLocale(): string | undefined {
  return activeLocale;
}

/** A date format kept at module level; it is rebuilt only when the window changes its language. */
export function uiDateFormat(options: Intl.DateTimeFormatOptions): {
  format(value: number | Date): string;
} {
  let built: { locale: string | undefined; format: Intl.DateTimeFormat } | undefined;
  return {
    format(value) {
      if (!built || built.locale !== activeLocale) {
        built = { locale: activeLocale, format: new Intl.DateTimeFormat(activeLocale, options) };
      }
      return built.format.format(value);
    },
  };
}
