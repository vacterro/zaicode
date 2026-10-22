#!/usr/bin/env node
/**
 * Fail a build that carries operator identity.
 *
 * `verify-fallback-sounds.mjs` answers "what audio ships". Nothing answered
 * "whose machine ships". `packages/ui/src/zaicode/zaicodeSettingsDefaults.json`
 * is packaged into every installer, and the pre-repair writer filled it with
 * the developer's profile name, avatar, absolute workspace paths and account
 * inventory; the published installer carried them.
 *
 * Two independent questions, both required:
 *
 *   1. SOURCE  -- the tracked defaults document contains no absolute path, no
 *      home-directory reference, no machine identifier and no operator value.
 *      It also must not name a sound the manifest does not allow, or a clean
 *      install starts with dead cues.
 *   2. ARTIFACT -- the built app.asar carries no operator path, no shipped
 *      avatar, no operator profile name and no account inventory. Scanning the
 *      source tree alone is what let the audio regression ship, so the payload
 *      is the unit of acceptance. That half lives in
 *      verify-artifact-payload.mjs; this file owns the source half and the CLI.
 *
 * Fail closed: an unreadable artifact, or a defaults document that cannot be
 * parsed, is a failure -- never a silent pass.
 *
 * Usage:
 *   node scripts/audio/verify-private-data.mjs [--dist packages/desktop/dist]
 *                                              [--mode source|artifact|both]
 *                                              [--json-out FILE]
 */
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { redact, scanMachineRoots, scanText } from "./scan-text.mjs";
import { checkArtifact } from "./verify-artifact-payload.mjs";

const DEFAULTS_REL = "packages/ui/src/zaicode/zaicodeSettingsDefaults.json";
const SOUNDS_REL = "packages/ui/src/assets/fastprompter-sounds";
const MANIFEST_REL = "scripts/audio/fallback-sounds.manifest";

/**
 * Settings fields whose VALUES are operator identity rather than product
 * design. A neutral default may keep the field (the UI reads it) but must not
 * carry entries: an account order or a hidden-account list names specific
 * subscriptions and, for CLI-backed engines, stable machine/account hashes.
 */
const IDENTITY_FIELDS = ["accountOrder", "meterHidden", "autoRetryProjects", "groups", "off"];

/** Families that are operator content in every case, never product defaults. */
const OPERATOR_FAMILIES = [
  "zaicode-avatar-uploads",
  "zaicode-presets-v1",
  "zaicode-lights-presets-v1",
];

/** Path shapes in the tracked defaults. Strict: that file is not vendor code. */
const SOURCE_PATTERNS = [
  { kind: "ABSOLUTE_WINDOWS_PATH", re: /[A-Za-z]:\\(?:[A-Za-z0-9_. -]{2,}\\){1,}[A-Za-z0-9_. -]*/g },
  { kind: "ABSOLUTE_POSIX_HOME", re: /(?:\/home\/|\/Users\/)[A-Za-z0-9_.-]{2,}/g },
  { kind: "UNC_PATH", re: /\\\\[A-Za-z0-9_.-]{2,}\\[A-Za-z0-9_.$-]{2,}/g },
];

const AUDIO = /\.(wav|mp3|ogg|flac)$/i;

function parseArgs(argv) {
  const out = { mode: "both" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dist") out.dist = argv[++i];
    else if (arg === "--mode") out.mode = argv[++i];
    else if (arg === "--json-out") out.jsonOut = argv[++i];
    else if (arg === "--root") out.root = argv[++i];
  }
  return out;
}

function allowlistedSounds(root) {
  const text = readFileSync(resolve(root, MANIFEST_REL), "utf8");
  return new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.replaceAll("\\", "/").toLowerCase()),
  );
}

function shippedSoundNames(root) {
  const names = new Set();
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      const full = resolve(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full, `${prefix}${name}/`);
        continue;
      }
      if (AUDIO.test(name)) names.add(`${prefix}${name}`.toLowerCase());
    }
  };
  walk(resolve(root, SOUNDS_REL), "");
  return names;
}

function parseFamily(settings, key) {
  const raw = settings[key];
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function checkDefaults(root) {
  const findings = [];
  const path = resolve(root, DEFAULTS_REL);
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    return [{ kind: "DEFAULTS_UNREADABLE", path, error: String(error) }];
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    return [{ kind: "DEFAULTS_NOT_JSON", path, error: String(error) }];
  }
  if (!doc || typeof doc !== "object" || typeof doc.settings !== "object") {
    return [{ kind: "DEFAULTS_BAD_SHAPE", path }];
  }
  findings.push(...scanText(raw, DEFAULTS_REL, SOURCE_PATTERNS));
  findings.push(...scanMachineRoots(raw, DEFAULTS_REL));

  // A profile name is not a path, but "the first profile is a person's name"
  // is exactly the defect that shipped. Shipped profiles must be neutral.
  const profiles = parseFamily(doc.settings, "zaicode-profiles");
  if (!profiles) {
    findings.push({ kind: "PROFILES_UNREADABLE", document: DEFAULTS_REL });
  } else {
    for (const profile of profiles.profiles ?? []) {
      if (profile?.avatar) {
        findings.push({ kind: "SHIPPED_AVATAR", document: DEFAULTS_REL, profile: profile.id });
      }
      if (typeof profile?.name === "string" && profile.name !== "Profile" && profile.name !== "Default") {
        findings.push({
          kind: "SHIPPED_PROFILE_NAME",
          document: DEFAULTS_REL,
          profile: profile.id,
          sample: redact(profile.name),
        });
      }
    }
  }

  // Operator content that a neutral document never carries.
  for (const family of OPERATOR_FAMILIES) {
    const parsed = parseFamily(doc.settings, family);
    if (parsed === undefined) continue;
    if (Array.isArray(parsed) ? parsed.length > 0 : Object.keys(parsed ?? {}).length > 0) {
      findings.push({ kind: "OPERATOR_FAMILY_SHIPPED", document: DEFAULTS_REL, family });
    }
  }

  // An identity field may stay (the UI reads it) but must stay empty.
  for (const [family, value] of Object.entries(doc.settings)) {
    const parsed = parseFamily(doc.settings, family);
    if (!parsed || typeof parsed !== "object") continue;
    for (const field of IDENTITY_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(parsed, field)) continue;
      const entry = parsed[field];
      const populated = Array.isArray(entry)
        ? entry.length > 0
        : entry && typeof entry === "object"
          ? Object.keys(entry).length > 0
          : entry !== null && entry !== undefined && entry !== false && entry !== "";
      if (populated) {
        findings.push({ kind: "OPERATOR_IDENTITY_FIELD", document: family, field, value });
      }
    }
  }

  // Personal greeting text is a preference, not a product default.
  const uiPrefs = parseFamily(doc.settings, "zaicode-ui-prefs-v1");
  if (uiPrefs && uiPrefs.greetingMode === "custom" && typeof uiPrefs.greetingText === "string" && uiPrefs.greetingText.trim()) {
    findings.push({ kind: "OPERATOR_GREETING", document: DEFAULTS_REL });
  }

  // A neutral default may only name a sound that actually ships and is allowed.
  const allowed = allowlistedSounds(root);
  const present = shippedSoundNames(root);
  for (const [key, value] of Object.entries(doc.settings)) {
    if (typeof value !== "string") continue;
    for (const match of value.matchAll(/fastprompter:([A-Za-z0-9_./-]+\.(?:wav|mp3|ogg|flac))/gi)) {
      const rel = match[1].replaceAll("\\", "/").toLowerCase();
      if (!allowed.has(rel) || !present.has(rel)) {
        findings.push({ kind: "DEFAULT_NAMES_ABSENT_SOUND", document: key, sound: rel });
      }
    }
  }
  return findings;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!["source", "artifact", "both"].includes(args.mode)) {
    console.error(`unknown --mode ${args.mode}`);
    return 2;
  }
  const root = resolve(args.root ?? ".");
  const report = { mode: args.mode, ok: false, findings: [] };

  if (args.mode === "source" || args.mode === "both") {
    report.source = checkDefaults(root);
    report.findings.push(...report.source);
  }
  if (args.mode === "artifact" || args.mode === "both") {
    const dist = args.dist ?? "packages/desktop/dist";
    try {
      const artifact = checkArtifact(resolve(dist));
      report.artifact_report = { ...artifact, findings: undefined };
      report.findings.push(...artifact.findings);
    } catch (error) {
      report.findings.push({ kind: "UNREADABLE_ARTIFACT", error: String(error) });
    }
  }

  report.ok = report.findings.length === 0;
  if (args.jsonOut) {
    mkdirSync(dirname(resolve(args.jsonOut)), { recursive: true });
    writeFileSync(resolve(args.jsonOut), `${JSON.stringify(report, null, 2)}\n`);
  }

  if (!report.ok) {
    console.error(`FAIL privacy gate: ${report.findings.length} finding(s)`);
    for (const finding of report.findings.slice(0, 20)) {
      console.error(`  ${finding.kind}: ${JSON.stringify({ ...finding, kind: undefined })}`);
    }
    return 1;
  }
  console.log(
    `PASS privacy gate: source defaults clean` +
      (report.artifact_report
        ? `, ${report.artifact_report.files_scanned} payload files scanned in ${report.artifact_report.artifact}`
        : ""),
  );
  return 0;
}

process.exit(main());
