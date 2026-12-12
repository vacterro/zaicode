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
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
}
