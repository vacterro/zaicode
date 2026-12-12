/** "Modes — click: Core · Shift+click: helper" -> heading and the rule, at the first dash. */
export function splitZaicodeMenuHeading(text: string): { heading: string; rule: string | null } {
  const at = text.indexOf(" — ");
  if (at <= 0) return { heading: text, rule: null };
  return { heading: text.slice(0, at), rule: text.slice(at + 3) || null };
}
