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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Fast case-variant pre-filter needles for `Buffer.indexOf`.
 *
 * Scanning 27k+ entries in app.asar must stay fast even when the machine's
 * account name is a short common word (`user`, `admin`, `owner`). Pre-filtering
 * with native Buffer search skips files that cannot contain the account token
 * before any string decoding or regex runs.
 */
export function buildAccountPreFilterNeedles(accountName) {
  if (!accountName || accountName.length < 2) return { latin1: [], utf16le: [] };
  const lower = accountName.toLowerCase();
  const upper = accountName.toUpperCase();
  const title = lower[0].toUpperCase() + lower.slice(1);
  const variants = [...new Set([accountName, lower, upper, title])];
  return {
    latin1: variants.map((v) => Buffer.from(v, "latin1")),
    utf16le: variants.map((v) => Buffer.from(v, "utf16le")),
  };
}

/**
 * Character offsets of `accountName` inside user/home directory paths in `text`.
 *
 * Bare substring matching of the OS account name fails catastrophically on
 * common Windows usernames (`user`, `admin`, `owner`, `david`): npm packages
 * contain `"role": "user"` and `configScope: "user"|"workspace"` thousands of
 * times, so bare matching both corrupts packaged JS during scrubbing and floods
 * the privacy gate with false positives. Anchoring on actual filesystem user
 * roots (`\Users\<name>`, `C:/Users/<name>`, `/Users/<name>`, `/home/<name>`,
 * `\Documents and Settings\<name>`, or a custom `homeDir` parent) catches real
 * path leaks in text, JSON and PE binaries for every username without touching
 * code literals or URL routes like `/api/users/user`.
 */
export function findAccountPathSpansInText(text, accountName, homeDir = null) {
  if (!accountName || accountName.length < 2) return [];
  const accountEsc = escapeRegExp(accountName);
  const accountLower = accountName.toLowerCase();
  const boundary = `(?=[\\\\/"'\`\\0\\s,;}\\])>]|$)`;
  const starts = new Set();

  const isWinHome = Boolean(homeDir && /^[A-Za-z]:[\\/]/.test(homeDir));
  const isMacHome = Boolean(homeDir && homeDir.startsWith("/Users/"));
  const isLinuxHome = Boolean(homeDir && homeDir.startsWith("/home/"));
  const checkWin = !homeDir || isWinHome;
  const checkMac = !homeDir || isMacHome;
  const checkLinux = !homeDir || isLinuxHome;

  // 1. Backslash-separated Windows/UNC/escaped paths: \Users\<name>, \\Users\\<name>.
  if (checkWin) {
    const backslashRe = new RegExp(
      `((?:\\\\)+(?:users|documents and settings)(?:\\\\)+)(${accountEsc})${boundary}`,
      "gi",
    );
    for (const match of text.matchAll(backslashRe)) {
      starts.add(match.index + match[1].length);
    }

    // 2. Drive-letter forward-slash paths: C:/Users/<name>, C:\/Users\/<name>.
    const driveSlashRe = new RegExp(
      `([A-Za-z]:(?:\\\\?\\/)+(?:users|documents and settings)(?:\\\\?\\/)+)(${accountEsc})${boundary}`,
      "gi",
    );
    for (const match of text.matchAll(driveSlashRe)) {
      starts.add(match.index + match[1].length);
    }
  }

  // 3. Root-anchored macOS /Users/<name> (capital U) and Linux /home/<name>.
  // Prefix is case-sensitive so REST routes like /api/users/user never match;
  // only the host OS's home root is checked so vendored JSDoc examples like
  // `@example /home/user` never fail a Windows build under C:\Users\user.
  const posixRoots = [
    ...(checkMac ? ["Users"] : []),
    ...(checkLinux ? ["home"] : []),
  ];
  if (posixRoots.length > 0) {
    const posixRe = new RegExp(
      `((?:^|[\\s"'\`=(\\[{\\0,;:])\\/(?:${posixRoots.join("|")})\\/)([^\\\\/"'\`\\0\\s,;}\\])>]+)${boundary}`,
      "g",
    );
    for (const match of text.matchAll(posixRe)) {
      if (match[2].toLowerCase() === accountLower) {
        starts.add(match.index + match[1].length);
      }
    }
  }

  // 4. Custom non-standard homedir parent (e.g. D:\Profiles\<name> or /opt/users/<name>).
  if (homeDir) {
    const cleaned = homeDir.replace(/[\\/]+$/, "");
    const sepAt = Math.max(cleaned.lastIndexOf("\\"), cleaned.lastIndexOf("/"));
    if (sepAt > 0) {
      const leaf = cleaned.slice(sepAt + 1);
      const parent = cleaned.slice(0, sepAt);
      const parentLeaf = parent.split(/[\\/]/).filter(Boolean).at(-1)?.toLowerCase() ?? "";
      if (
        leaf.toLowerCase() === accountLower &&
        parent.length >= 3 &&
        !["users", "home", "documents and settings"].includes(parentLeaf)
      ) {
        const parentPattern = parent
          .split(/[\\/]+/)
          .map(escapeRegExp)
          .join("(?:\\\\+|\\\\?\\/+)");
        const customRe = new RegExp(
          `(${parentPattern}(?:\\\\+|\\\\?\\/+))(${accountEsc})${boundary}`,
          "gi",
        );
        for (const match of text.matchAll(customRe)) {
          starts.add(match.index + match[1].length);
        }
      }
    }
  }

  return [...starts].sort((a, b) => a - b);
}

/**
 * Byte offsets of `accountName` inside path contexts in `buf`, for latin1 and
 * utf16le independently (computed against the original unmodified buffer).
 */
export function findAccountPathByteOffsets(buf, accountName, options = {}) {
  const { homeDir = homedir(), needles = buildAccountPreFilterNeedles(accountName) } = options;
  if (!accountName || accountName.length < 2) return { latin1: [], utf16le: [] };
  const latin1 = needles.latin1.some((n) => buf.indexOf(n) >= 0)
    ? findAccountPathSpansInText(buf.toString("latin1"), accountName, homeDir)
    : [];
  const utf16le = needles.utf16le.some((n) => buf.indexOf(n) >= 0)
    ? findAccountPathSpansInText(buf.toString("utf16le"), accountName, homeDir).map((i) => i * 2)
    : [];
  return { latin1, utf16le };
}

/** True when `buf` carries `accountName` inside any user/home filesystem path. */
export function hasAccountPathLeak(buf, accountName, options = {}) {
  if (!accountName || accountName.length < 2) return false;
  const { homeDir = homedir(), needles = buildAccountPreFilterNeedles(accountName) } = options;
  if (
    needles.latin1.some((n) => buf.indexOf(n) >= 0) &&
    findAccountPathSpansInText(buf.toString("latin1"), accountName, homeDir).length > 0
  ) {
    return true;
  }
  if (
    needles.utf16le.some((n) => buf.indexOf(n) >= 0) &&
    findAccountPathSpansInText(buf.toString("utf16le"), accountName, homeDir).length > 0
  ) {
    return true;
  }
  return false;
}
