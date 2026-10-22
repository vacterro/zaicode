/**
 * Shared text signals for the privacy gates.
 *
 * Both halves of the gate (tracked defaults document, built payload) ask the
 * same question of different bytes: does this text name a machine, a person, or
 * a checkout? Keeping the escape handling and the redaction in one place is
 * what makes the two answers comparable.
 */
import { homedir } from "node:os";
import process from "node:process";

/**
 * Canary values used by the red-control tests. They are synthetic and must
 * never appear in a real build; a match in production bytes is a leak too,
 * because no operator has this name, so it means someone injected fixtures.
 */
export const CANARIES = [
  "canary-operator",
  "C:\\Users\\canary-operator",
  "/home/canary-operator",
  "canary-machine-id",
  "canary-avatar-reference",
  "canary-provider-account",
];

/**
 * Developer checkouts and every path under the machine's own home directory are
 * identity regardless of drive letter or layout.
 */
export const MACHINE_ROOTS = [homedir(), process.cwd()].filter(
  (value) => value && value.length > 4,
);

/**
 * A real path is escaped up to four times over: the defaults document stores
 * each settings family as a JSON string, the renderer inlines that document
 * into a template literal, and the bundler escapes it again. Patterns written
 * for a normal path have to match every layer, or the gate passes a leak it can
 * technically see.
 */
export function unescapeLayers(text, passes = 4) {
  const variants = [text];
  let current = text;
  for (let pass = 0; pass < passes; pass += 1) {
    const next = current.replaceAll("\\\\", "\\").replaceAll('\\"', '"');
    if (next === current) break;
    current = next;
    variants.push(current);
  }
  return variants;
}

/** Keep enough to locate a leak without republishing it. */
export function redact(value) {
  if (value.length <= 8) return "<short>";
  return `${value.slice(0, 4)}...${value.slice(-3)} (${value.length} chars)`;
}

/** Every canary and every pattern match in one document, deduplicated. */
export function scanText(text, label, patterns) {
  const findings = [];
  const seen = new Set();
  for (const variant of unescapeLayers(text)) {
    for (const { kind, re } of patterns) {
      for (const match of variant.matchAll(re)) {
        const sample = redact(match[0]);
        const key = `${kind}:${sample}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ kind, document: label, sample });
      }
    }
  }
  for (const canary of CANARIES) {
    if (text.includes(canary)) findings.push({ kind: "CANARY_FOUND", document: label, canary });
  }
  return findings;
}

/** Paths that are identity because they point at this machine's home or checkout. */
export function scanMachineRoots(text, label, roots = MACHINE_ROOTS) {
  const findings = [];
  const seen = new Set();
  for (const variant of unescapeLayers(text)) {
    const lowered = variant.toLowerCase();
    for (const root of roots) {
      const needle = root.toLowerCase();
      let from = 0;
      for (;;) {
        const at = lowered.indexOf(needle, from);
        if (at < 0) break;
        from = at + needle.length;
        const end = variant.slice(at).search(/["',;\r\n]/);
        const value = end < 0 ? variant.slice(at) : variant.slice(at, at + end);
        const sample = redact(value);
        if (seen.has(sample)) continue;
        seen.add(sample);
        findings.push({ kind: "OPERATOR_HOME_PATH", document: label, sample });
      }
    }
  }
  return findings;
}

/** The current account's user name, which no redistributed build may contain. */
export function machineAccountName() {
  try {
    const home = homedir();
    const parts = home.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? null;
  } catch {
    return null;
  }
}
