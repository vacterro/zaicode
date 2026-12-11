import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  zaicodeAuditNextWaveId,
  zaicodeAuditProfileManifestHash,
  zaicodeAuditQuick3Wave,
  type ZaicodeAuditQuick3Profile,
  type ZaicodeAuditQuick3Wave,
} from "./zaicode-audit-quick3.js";

/**
 * What counts as a finished audit wave (Wave 5).
 *
 * This is the gate the operator's complaint turns on: the old system accepted
 * something that merely described how it would audit, and moved on. A report
 * is valid only when it carries the wave's own terminal line, its done
 * marker, and either at least one correctly formed finding with every
 * required field, or that wave's exact no-findings sentence -- AND it belongs
 * to this run, this project, and is chained to the predecessor's hash.
 *
 * Two rules the validator will not bend:
 *
 * 1. It never REPAIRS. A missing STATUS line is a rejection with a reason, not
 *    an invitation to inject one. Injecting the marker would make the gate
 *    agree with a report the model did not write.
 * 2. Plan-shaped output is rejected explicitly, by name, so the operator sees
 *    why the wave did not advance instead of watching it stall.
 */

export type ZaicodeAuditRejectReason =
  | "empty"
  | "missing-terminal-line"
  | "terminal-line-not-last"
  | "missing-done-marker"
  | "missing-identity"
  | "wrong-identity"
  | "wrong-run"
  | "wrong-predecessor"
  | "no-findings-marker-and-no-tickets"
  | "malformed-ticket"
  | "ticket-missing-fields"
  | "ticket-unclassified"
  | "plan-shaped"
  | "artifact-missing"
  | "artifact-hash-mismatch"
  | "contradictory-clean-marker";

export interface ZaicodeAuditArtifactContext {
  /** The project the campaign is for, as the report must name it. */
  projectName: string;
  runId: string;
  waveId: string;
  /** sha256 of the durable predecessor artifact, when the wave depends on one. */
  predecessorSha256?: string;
  /** sha256 of THIS artifact, computed where crypto lives. */
  artifactSha256?: string;
  /** False when the file is not on disk at all. */
  artifactExists?: boolean;
  profile?: ZaicodeAuditQuick3Profile;
}

export interface ZaicodeAuditValidatedFinding {
  ticket: string;
  ticketKey: string;
  severity: "P0" | "P1" | "P2" | "P3" | "UNSPECIFIED";
  title: string;
  fields: Record<string, string[]>;
  evidence: string[];
  affectedFiles: string[];
  reproduction: string[];
  requiredFixes: string[];
  acceptanceTests: string[];
  classification: string | null;
}

export interface ZaicodeAuditValidation {
  valid: boolean;
  reason?: ZaicodeAuditRejectReason;
  detail: string;
  tickets: string[];
  /** Structured verified findings parsed by this same canonical gate (never a second parser). */
  parsedFindings?: ZaicodeAuditValidatedFinding[];
  /** Present when the wave is valid and not final. */
  nextWaveId?: "core" | "second" | "performance" | null;
}

/** PLAN- shaped output: prose about auditing or implementing, not findings. */
const PLAN_SHAPED = [
  /\bhere'?s? (?:how|the plan|my plan|what i would|i would)\b/i,
  /\bplan for (?:this|the) (?:audit|review|wave)\b/i,
  /\b(?:i|we) (?:will|would) (?:then )?(?:run|perform|start) (?:the )?audit\b/i,
  /\bnext steps? to (?:implement|fix|audit)\b/i,
];

/**
 * The wave's done marker in any shape the reporter contract allows: a plain
 * field (`CORE_DONE_WHEN: ...`), a bullet, a bold field (`**CORE_DONE_WHEN:**`)
 * or a Markdown heading (`## CORE_DONE_WHEN`). T-629: a complete nine-finding
 * CORE report wrote the marker as a heading, passed every other gate, and was
 * rejected as "partial" on this line alone -- the live BZ_MAP_MAG campaign
 * stayed blocked while its report was valid. The heading carries the same
 * contract sentence; only the decoration differs.
 */
function hasDoneMarkerInLine(line: string, marker: string): boolean {
  const normalized = line
    .trim()
    .replace(/^[#>*+\-\s]+/, "")
    .replace(/\*\*/g, "")
    .trim()
    .toUpperCase();
  const bare = marker.replace(/:$/, "").toUpperCase();
  return normalized.startsWith(marker.toUpperCase()) || normalized === bare;
}

const EXTRA_FINDING_FIELDS = [
  "DISPOSITION",
  "VERDICT",
  "SEVERITY",
  "PRIORITY",
  "FILES",
  "AFFECTED_FILES",
  "AFFECTED FILES",
  "FILE",
  "REPRODUCTION",
  "REPRO",
  "EXPECTED",
  "ACCEPTANCE",
  "ACCEPTANCE_TESTS",
  "ACCEPTANCE TESTS",
] as const;

const PRIOR_DISPOSITIONS = new Set([
  "CONFIRMED_FIXED", "NO_REMAINING_OBJECTIVE_DEFECT", "NOT_REPRODUCIBLE",
  "SUPERSEDED", "STILL_REPRODUCIBLE", "DUPLICATE",
]);

function reportStructure(text: string): string[] {
  let fence: string | null = null;
  return text.split("\n").map((raw) => {
    const line = raw.trim();
    const delimiter = /^(\x60{3,}|~{3,})/.exec(line)?.[0];
    if (fence) {
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length &&
        !line.slice(delimiter.length).trim()) fence = null;
      return "";
    }
    if (delimiter) fence = delimiter;
    return delimiter || line.startsWith(">") ? "" : line;
  });
}

function findingHeader(line: string): string {
  return line.replace(/^[#*+\-\s]+/, "").replace(/\*\*/g, "").trim();
}

function priorDisposition(line: string): { verdict: string; detail: string } | null {
  const header = findingHeader(line);
  const arrow = /^[A-Z0-9]+-\d+\s*(?:→|->)\s*([A-Z_]*)(.*)$/i.exec(header);
  if (arrow) return { verdict: arrow[1]!.toUpperCase(), detail: arrow[2]! };
  const annotation = /^[A-Z0-9]+-\d+(?:\s+is\s+|\s*(?:\([^)]+\))?\s*:\s*)([A-Z_]+)(.*)$/.exec(header);
  if (annotation && (PRIOR_DISPOSITIONS.has(annotation[1]!) || annotation[1] === "UNKNOWN")) {
    return { verdict: annotation[1]!, detail: annotation[2]! };
  }
  return null;
}

const FILE_PATH_PATTERN =
  /(?:^|[\s`"'(\[])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|cs|rb|php|swift|sh|bash|ps1|cmd|json|yaml|yml|toml|md|css|scss|html|sql|cjs|mjs)(?::\d+(?:-\d+)?)?)/g;

function normalizeAuditSeverity(raw: string): ZaicodeAuditValidatedFinding["severity"] {
  const upper = raw.toUpperCase();
  if (/\bP0\b|\bCRITICAL\b|\bBLOCKER\b/.test(upper)) return "P0";
  if (/\bP1\b|\bHIGH\b/.test(upper)) return "P1";
  if (/\bP2\b|\bMEDIUM\b|\bMODERATE\b/.test(upper)) return "P2";
  if (/\bP3\b|\bLOW\b|\bMINOR\b/.test(upper)) return "P3";
  return "UNSPECIFIED";
}

function extractAffectedFiles(lines: readonly string[]): string[] {
  const found = new Set<string>();
  for (const line of lines) {
    FILE_PATH_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FILE_PATH_PATTERN.exec(line)) !== null) {
      const candidate = match[1]?.trim().replace(/[),.;:`'"]+$/, "");
      if (candidate && !candidate.startsWith("http://") && !candidate.startsWith("https://")) {
        found.add(candidate);
      }
    }
  }
  return [...found];
}

function matchFieldPrefix(
  line: string,
  candidates: readonly string[],
): { field: string; value: string } | null {
  const stripped = line.replace(/^[-*]\s+/, "");
  for (const field of candidates) {
    for (const prefix of [
      `${field}:`,
      `**${field}**:`,
      `**${field}:**`,
      // A model may write `**EVIDENCE**` as a markdown heading with no
      // trailing colon. That carries the same field fact; rejecting it
      // blocks an otherwise complete audit and leaves the Director WAITING.
      `**${field}**`,
    ]) {
      if (stripped.toUpperCase().startsWith(prefix.toUpperCase())) {
        return { field, value: stripped.slice(prefix.length).trim() };
      }
    }
  }
  return null;
}

/**
 * Every finding this wave files, as (ticket, fieldsFound, structured). A ticket
 * is a heading or a bullet whose text starts with the wave's prefix; the fields
 * are collected until the next ticket by this single canonical validator.
 */
function parseTickets(
  text: string,
  wave: ZaicodeAuditQuick3Wave,
): {
  ticket: string;
  fields: string[];
  classified: boolean;
  structured: ZaicodeAuditValidatedFinding;
}[] {
  const out: {
    ticket: string;
    fields: string[];
    classified: boolean;
    structured: ZaicodeAuditValidatedFinding;
  }[] = [];
  const all = reportStructure(text);
  const indexes = all
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => findingHeader(line).startsWith(wave.ticketPrefix) && !priorDisposition(line));
  const recognizedFields: readonly string[] = [...wave.findingFields, ...EXTRA_FINDING_FIELDS];

  indexes.forEach((entry, position) => {
    const end = position + 1 < indexes.length ? indexes[position + 1]!.index : all.length;
    const body = all.slice(entry.index, end);
    const fields = new Set<string>();
    const fieldValues: Record<string, string[]> = {};
    let classified = false;
    let classification: string | null = null;
    let activeField: string | null = null;

    for (let idx = 1; idx < body.length; idx += 1) {
      const line = body[idx]!;
      if (!line) continue;
      if (
        priorDisposition(line) ||
        line === wave.terminalLine ||
        hasDoneMarkerInLine(line, wave.doneMarker) ||
        line === wave.noFindingsMarker
      ) {
        activeField = null;
        continue;
      }
      if (wave.classifications) {
        const hit = wave.classifications.find((value) => line.includes(value));
        if (hit) {
          classified = true;
          classification ??= hit;
        }
      }
      const matched = matchFieldPrefix(line, recognizedFields);
      if (matched) {
        if ((wave.findingFields as readonly string[]).includes(matched.field)) {
          fields.add(matched.field);
        }
        activeField = matched.field;
        fieldValues[matched.field] ??= [];
        if (matched.value) fieldValues[matched.field]!.push(matched.value);
      } else if (activeField && !line.startsWith("#")) {
        const cleaned = line.replace(/^[-*]\s+/, "").trim();
        if (cleaned) {
          fieldValues[activeField] ??= [];
          fieldValues[activeField]!.push(cleaned);
        }
      }
    }

    const ticket = findingHeader(entry.line);
    const keyMatch = /^([A-Z0-9]+-\d+)/.exec(ticket);
    const ticketKey = keyMatch?.[1] ?? ticket;
    const title = keyMatch ? ticket.slice(keyMatch[0].length).replace(/^[\s:\-–—]+/, "").trim() || ticket : ticket;
    const severityLines = [...(fieldValues["SEVERITY"] ?? []), ...(fieldValues["PRIORITY"] ?? [])];
    const severityFromField = severityLines.length > 0 ? normalizeAuditSeverity(severityLines.join(" ")) : "UNSPECIFIED";
    const severity = severityFromField !== "UNSPECIFIED" ? severityFromField : normalizeAuditSeverity(ticket);

    const evidence = [
      ...(fieldValues["EVIDENCE"] ?? []),
      ...(fieldValues["DEFECT"] ?? []),
      ...(fieldValues["ISSUE"] ?? []),
    ];
    const explicitFileLines = [
      ...(fieldValues["FILES"] ?? []),
      ...(fieldValues["AFFECTED_FILES"] ?? []),
      ...(fieldValues["AFFECTED FILES"] ?? []),
      ...(fieldValues["FILE"] ?? []),
    ];
    const affectedFiles = extractAffectedFiles([
      ...explicitFileLines,
      ...(fieldValues["EVIDENCE"] ?? []),
      ...(fieldValues["DEFECT"] ?? []),
      ...(fieldValues["ISSUE"] ?? []),
      ...(fieldValues["REPAIR"] ?? []),
      ...(fieldValues["OPTIMIZE"] ?? []),
    ]);
    const reproduction = [
      ...(fieldValues["REPRODUCTION"] ?? []),
      ...(fieldValues["REPRO"] ?? []),
    ];
    const requiredFixes = [
      ...(fieldValues["REPAIR"] ?? []),
      ...(fieldValues["OPTIMIZE"] ?? []),
      ...(fieldValues["GUARDRAIL"] ?? []),
    ];
    const acceptanceTests = [
      ...(fieldValues["VERIFY"] ?? []),
      ...(fieldValues["ACCEPTANCE"] ?? []),
      ...(fieldValues["ACCEPTANCE_TESTS"] ?? []),
      ...(fieldValues["ACCEPTANCE TESTS"] ?? []),
    ];

    out.push({
      ticket,
      fields: [...fields],
      classified,
      structured: {
        ticket,
        ticketKey,
        severity,
        title,
        fields: fieldValues,
        evidence,
        affectedFiles,
        reproduction,
        requiredFixes,
        acceptanceTests,
        classification,
      },
    });
  });
  return out;
}

export function validateZaicodeAuditArtifact(
  text: string,
  context: ZaicodeAuditArtifactContext,
): ZaicodeAuditValidation {
  const profile = context.profile ?? ZAICODE_AUDIT_QUICK3_PROFILE;
  const wave = zaicodeAuditQuick3Wave(context.waveId);
  const reject = (reason: ZaicodeAuditRejectReason, detail: string): ZaicodeAuditValidation => ({
    valid: false,
    reason,
    detail,
    tickets: [],
  });

  if (!wave) return reject("wrong-identity", `unknown wave ${context.waveId}`);
  if (context.artifactExists === false) {
    return reject("artifact-missing", `the ${wave.id} artifact file is not on disk`);
  }
  if (!text || !text.trim()) return reject("empty", "the report is empty");

  const trimmed = text.trim();
  const allLines = trimmed.split("\n").map((line) => line.trim());
  const structuralLines = reportStructure(trimmed);
  const structuralText = structuralLines.join("\n");

  // 1. The terminal line, and it must END the report.
  if (!trimmed.includes(wave.terminalLine)) {
    return reject("missing-terminal-line", `the report does not contain "${wave.terminalLine}"`);
  }
  const lastMeaningful = [...allLines].reverse().find((line) => line.length > 0) ?? "";
  if (lastMeaningful !== wave.terminalLine) {
    return reject("terminal-line-not-last", `"${wave.terminalLine}" is present but is not the last line of the report`);
  }

  // 2. The done marker, in field, bullet, bold or heading form.
  if (!structuralLines.some((line) => hasDoneMarkerInLine(line, wave.doneMarker))) {
    return reject("missing-done-marker", `the report does not contain a "${wave.doneMarker}" line`);
  }

  // 3. Identity: this run, this project, this wave.
  if (context.projectName && !structuralText.includes(context.projectName)) {
    return reject("missing-identity", `the report does not name the project (${context.projectName})`);
  }
  if (context.runId && !structuralText.includes(context.runId)) {
    return reject("wrong-run", `the report does not name this run (${context.runId})`);
  }

  // 4. Chain to the predecessor.
  if (wave.dependsOn.length > 0) {
    if (!context.predecessorSha256) {
      return reject("wrong-predecessor", `${wave.id} depends on ${wave.dependsOn.join(", ")} but no predecessor hash was supplied`);
    }
    if (!structuralText.includes(context.predecessorSha256)) {
      return reject("wrong-predecessor", `the report does not carry the predecessor artifact hash ${context.predecessorSha256}`);
    }
  }

  // 5. Findings, or the wave's exact no-findings sentence. The sentence must
  // be an exact line of its own: a quoted instruction that merely CONTAINS
  // the marker is not the wave's verdict (SAIHANDOFF §8).
  const hasNoFindings = structuralLines.includes(wave.noFindingsMarker);
  const tickets = parseTickets(trimmed, wave);
  if (!hasNoFindings && tickets.length === 0) {
    // A report with neither is either empty of substance or a plan. Say which.
    const looksLikePlan = PLAN_SHAPED.some((pattern) => pattern.test(trimmed));
    if (looksLikePlan) {
      return reject(
        "plan-shaped",
        "the response describes how it would audit or implement instead of reporting verified findings; a plan does not advance a wave",
      );
    }
    return reject(
      "no-findings-marker-and-no-tickets",
      `the report has no "${wave.ticketPrefix}N" finding and does not contain "${wave.noFindingsMarker}"`,
    );
  }

  const dispositions = structuralLines.map(priorDisposition).filter((entry) => entry !== null);
  for (const disposition of dispositions) {
    if (!PRIOR_DISPOSITIONS.has(disposition.verdict)) {
      return reject("malformed-ticket", `invalid prior finding disposition ${disposition.verdict || "(empty)"}`);
    }
    if (disposition.verdict === "STILL_REPRODUCIBLE") {
      if (hasNoFindings) return reject("contradictory-clean-marker", "a prior finding is still reproducible");
      const referenced: string[] = disposition.detail.match(/[A-Z0-9]+-\d+/g) ?? [];
      if (!tickets.some((entry) => referenced.includes(entry.structured.ticketKey))) {
        return reject("malformed-ticket", "a still-reproducible prior finding must reference its verified re-filed finding");
      }
    }
  }
  for (const entry of tickets) {
    if (!/^[A-Z0-9]+-\d+$/.test(entry.structured.ticketKey)) {
      return reject("malformed-ticket", `invalid finding identity ${entry.ticket}`);
    }
    const fields = entry.structured.fields;
    const missing = wave.findingFields.filter((field) => !fields[field]?.some((value) => value.trim()));
    if (missing.length > 0) {
      return reject("ticket-missing-fields", `${entry.ticket} is missing ${missing.join(", ")}`);
    }
    if (wave.classifications && !entry.classified) {
      return reject("ticket-unclassified", `${entry.ticket} is not classified as one of ${wave.classifications.join(", ")}`);
    }
    const fieldDisposition = [...(fields.DISPOSITION ?? []), ...(fields.VERDICT ?? [])];
    if (fieldDisposition.some((value) => !PRIOR_DISPOSITIONS.has(value.toUpperCase()))) {
      return reject("malformed-ticket", `${entry.ticket} has an unknown disposition`);
    }
    if (!hasNoFindings) continue;
    const defect = [...(fields.DEFECT ?? []), ...(fields.ISSUE ?? [])].join(" ").trim();
    // Legacy full-field dispositions remain valid when the defect and remedy
    // are both explicitly absent. Prefix matches cannot hide a mixed finding.
    const absentDefect = /^(?:none(?: observed(?: for the supplied contract)?)?|no (?:verified )?defect|no remaining objective defect|not reproducible)\.?$/i.test(defect);
    const noRepair = /^(?:no (?:repair|change|optimization) (?:required|needed)|none|n\/a)\.?$/i.test(entry.structured.requiredFixes.join(" ").trim());
    if (!absentDefect || !noRepair || fieldDisposition.some((value) => value.toUpperCase() === "STILL_REPRODUCIBLE")) {
      return reject("contradictory-clean-marker", `${entry.ticket} is incompatible with the wave's clean verdict`);
    }
  }
  if (hasNoFindings && tickets.length === 0 &&
    structuralLines.some((line) => matchFieldPrefix(line, wave.findingFields))) {
    return reject("malformed-ticket", "clean report contains unbound finding fields");
  }

  // 6. The digest the campaign will record.
  if (context.artifactSha256 !== undefined && !/^[0-9a-f]{64}$/.test(context.artifactSha256)) {
    return reject("artifact-hash-mismatch", `artifact sha256 ${context.artifactSha256} is not a sha256`);
  }

  return {
    valid: true,
    detail: hasNoFindings
      ? `${wave.id} reported no verified findings, and said so with the exact marker`
      : `${wave.id} reported ${tickets.length} verified finding(s) with every required field`,
    // Third live-wave incident, same class: a clean wave that also disposes
    // prior findings with FULL four-field entries (`DEFECT: None observed`)
    // still names those tickets, and a consumer that counts `tickets` would
    // turn the clean marker into a findings round. `tickets` is therefore
    // the same truth as `parsedFindings`: empty when the wave said clean.
    tickets: hasNoFindings ? [] : tickets.map((entry) => entry.ticket),
    parsedFindings: hasNoFindings ? [] : tickets.map((entry) => entry.structured),
    nextWaveId: zaicodeAuditNextWaveId(wave.id),
  };
}

/** Progress is derived from durable, validated artifacts -- never from optimism. */
export function zaicodeAuditProgress(
  validated: Readonly<Record<string, boolean>>,
  profile: ZaicodeAuditQuick3Profile = ZAICODE_AUDIT_QUICK3_PROFILE,
): { done: number; total: number; label: string; nextWaveId: string | null } {
  const done = profile.waves.filter((wave) => validated[wave.id] === true).length;
  const next = profile.waves.find((wave) => validated[wave.id] !== true) ?? null;
  return {
    done,
    total: profile.waves.length,
    label: `${done}/${profile.waves.length}`,
    nextWaveId: next?.id ?? null,
  };
}

/** The manifest stamp a campaign records so a later report is judged by the same contract. */
export function zaicodeAuditCampaignBinding(profile: ZaicodeAuditQuick3Profile = ZAICODE_AUDIT_QUICK3_PROFILE) {
  return {
    profileId: profile.id,
    profileVersion: profile.version,
    manifestHash: zaicodeAuditProfileManifestHash(profile),
    waveIds: profile.waves.map((wave) => wave.id),
  };
}
