/**
 * SRC-112: read-only projection of the SubSaipen OUTBOX files.
 *
 * A SubSaipen leaves finished work in `.saipen/extensions/subs/<role>/kitchen/OUTBOX.md`
 * (PROTOCOL.md § 2). ZAICODE never writes those files: it shows what is ready,
 * counts what a person must decide, and offers the Collect/continue commands.
 * The protocol keeps ownership of admission -- a button here only queues the
 * canonical `saipen collect <producer>` command.
 */

export type ZaicodeOutboxStatus = "ready" | "draft" | "blocked" | "reviewed" | "stale";

export const ZAICODE_OUTBOX_STATUSES: readonly ZaicodeOutboxStatus[] = [
  "ready",
  "draft",
  "blocked",
  "reviewed",
  "stale",
];

export interface ZaicodeOutboxPackage {
  /** `WIKI-001` from the `## WIKI-001: title` heading. */
  id: string;
  title: string;
  status: ZaicodeOutboxStatus | null;
  summary: string | null;
  producer: string | null;
  severity: string | null;
  critical: boolean;
  /** Package identity plus producer-recorded provenance, independent of composer state. */
  generation: string;
}

/** One bold field of an OUTBOX package: `- **status:** ready`. */
function fieldValue(block: string, field: string): string | null {
  const match = new RegExp(`^\\s*-\\s+\\*\\*${field}:\\*\\*\\s*(.*)$`, "m").exec(block);
  const value = (match?.[1] ?? "").trim();
  return value || null;
}

export function parseZaicodeOutbox(content: string): ZaicodeOutboxPackage[] {
  const packages: ZaicodeOutboxPackage[] = [];
  // A package starts at `## <ID>: title` and runs until the next one.
  const heading = /^##\s+([A-Za-z][\w-]*-\d+)\s*:\s*(.+)$/gm;
  const starts: { id: string; title: string; at: number }[] = [];
  for (const match of content.matchAll(heading)) {
    starts.push({ id: match[1]!, title: match[2]!.trim(), at: match.index });
  }
  for (const [index, start] of starts.entries()) {
    const end = starts[index + 1]?.at ?? content.length;
    const block = content.slice(start.at, end);
    const rawStatus = fieldValue(block, "status");
    const status = ZAICODE_OUTBOX_STATUSES.find((candidate) => candidate === rawStatus) ?? null;
    packages.push({
      id: start.id,
      title: start.title,
      status,
      summary: fieldValue(block, "summary"),
      producer: fieldValue(block, "producer"),
      severity: fieldValue(block, "severity"),
      critical: fieldValue(block, "critical") === "true",
      generation: JSON.stringify([
        start.id,
        fieldValue(block, "source_head"),
        fieldValue(block, "source_tree_fingerprint"),
        fieldValue(block, "role_revision"),
      ]),
    });
  }
  return packages;
}

export interface ZaicodeOutboxCounts {
  ready: number;
  draft: number;
  blocked: number;
  reviewed: number;
  stale: number;
  /** `ready` plus `blocked`: what the outbox wants a person to look at. */
  actionable: number;
}

/** Packages a person must decide about: `ready` first, then what is blocked on something. */
export function zaicodeOutboxCounts(
  packages: readonly ZaicodeOutboxPackage[],
): ZaicodeOutboxCounts {
  const counts: ZaicodeOutboxCounts = {
    ready: 0,
    draft: 0,
    blocked: 0,
    reviewed: 0,
    stale: 0,
    actionable: 0,
  };
  for (const entry of packages) {
    if (entry.status && entry.status in counts) counts[entry.status] += 1;
  }
  counts.actionable = counts.ready + counts.blocked;
  return counts;
}

/** Every producer that has at least one ready package, alphabetical. */
export function zaicodeReadyProducers(packages: readonly ZaicodeOutboxPackage[]): string[] {
  return [
    ...new Set(
      packages.filter((entry) => entry.status === "ready").map((entry) => entry.producer ?? ""),
    ),
  ]
    .filter(Boolean)
    .sort();
}

/**
 * T-565: exact grammar of the installed SAIPEN CLI. Top-level `collect` admits
 * only the two complete-package producers; the four core-review sub roles use
 * `sub collect`. Any other name is refused rather than guessed.
 */
export const ZAICODE_SAIPEN_COLLECT_PRODUCERS = ["saitranslate", "saiwiki"] as const;
export const ZAICODE_SUB_COLLECT_ROLES = ["saihunt", "saitest", "saipython", "saiui"] as const;

export function zaicodeCollectCommand(role: string): string | null {
  if ((ZAICODE_SAIPEN_COLLECT_PRODUCERS as readonly string[]).includes(role))
    return `saipen collect ${role}`;
  if ((ZAICODE_SUB_COLLECT_ROLES as readonly string[]).includes(role))
    return `saipen sub collect ${role}`;
  return null;
}

export type ZaicodeCollectGenerationStatus =
  | "OUTBOX_READY"
  | "COLLECT_QUEUED"
  | "HOST_ACCEPTED"
  | "COLLECT_EXECUTING"
  | "SAIPEN_INTAKE_ACCEPTED"
  | "COLLECT_TERMINAL"
  | "COLLECT_REFUSED";

export const ZAICODE_COLLECT_STORAGE_KEY = "zaicode:collect_admissions";
export const ZAICODE_COLLECT_OUTCOMES_KEY = "zaicode:collect_outcomes";

/**
 * T-635: outcomes that end this generation's collect attempts. `INTEGRATED`
 * and `ALREADY_CONSUMED` are terminal successes; `STALE` is terminal for this
 * generation too — a stale package waits for a meaningful replacement
 * (a new generation), never for a retry of the same bytes.
 */
export const ZAICODE_TERMINAL_COLLECT_OUTCOMES: ReadonlySet<string> = new Set([
  "INTEGRATED",
  "ALREADY_CONSUMED",
  "STALE",
]);

function readDurableOutcomes(): Record<string, { status: string; reason: string | null; at: number }> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(ZAICODE_COLLECT_OUTCOMES_KEY);
    return raw ? (JSON.parse(raw) as ReturnType<typeof readDurableOutcomes>) : {};
  } catch {
    return {};
  }
}

function readDurableCollectLedger(): Record<string, string[]> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(ZAICODE_COLLECT_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

function writeDurableCollectLedger(ledger: Record<string, string[]>): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(ZAICODE_COLLECT_STORAGE_KEY, JSON.stringify(ledger));
  } catch {
    // ignore
  }
}

/** Automatic delivery attempts, not a second accepted task queue. */
export class ZaicodeOutboxCollectGuard {
  private readonly sent = new Map<string, Map<string, Set<string>>>();

  resetForTest(): void {
    this.sent.clear();
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(ZAICODE_COLLECT_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }

  /** T-565: record an authoritative SAIPEN collect outcome; distinct from Host ACK. */
  recordCollectOutcome(
    workspaceKey: string,
    producer: string,
    generation: string,
    outcome: { status: string; reason: string | null },
  ): void {
    if (typeof localStorage === "undefined") return;
    try {
      const outcomes = readDurableOutcomes();
      const key = `${workspaceKey}:${producer}:${generation}`;
      const previous = outcomes[key];
      if (previous?.status === "TERMINAL_SUCCESS") return;
      outcomes[key] = { status: outcome.status, reason: outcome.reason, at: Date.now() };
      localStorage.setItem(ZAICODE_COLLECT_OUTCOMES_KEY, JSON.stringify(outcomes));
    } catch {
      // ignore
    }
  }

  getCollectOutcome(
    workspaceKey: string,
    producer: string,
    generation: string,
  ): { status: string; reason: string | null; at: number } | null {
    return readDurableOutcomes()[`${workspaceKey}:${producer}:${generation}`] ?? null;
  }

  isGenerationCollected(workspaceKey: string, producer: string, generation: string): boolean {
    const memory = this.sent.get(workspaceKey)?.get(producer);
    if (memory?.has(generation)) return true;
    const durable = readDurableCollectLedger();
    const durableKey = `${workspaceKey}:${producer}`;
    return Boolean(durable[durableKey]?.includes(generation));
  }

  markGenerationCollected(workspaceKey: string, producer: string, generation: string): void {
    let workspace = this.sent.get(workspaceKey);
    if (!workspace) {
      workspace = new Map();
      this.sent.set(workspaceKey, workspace);
    }
    let previous = workspace.get(producer);
    if (!previous) {
      previous = new Set();
      workspace.set(producer, previous);
    }
    previous.add(generation);

    const durable = readDurableCollectLedger();
    const durableKey = `${workspaceKey}:${producer}`;
    const list = durable[durableKey] ?? [];
    if (!list.includes(generation)) {
      list.push(generation);
      durable[durableKey] = list;
      writeDurableCollectLedger(durable);
    }
  }

  /**
   * T-412 & T-505: durable across cold application restart and separate windows.
   * A generation is only "sent" when the host accepted the command; a refusal puts
   * the generation back so the next attempt can deliver it again.
   */
  async collect(
    workspaceKey: string,
    packages: readonly ZaicodeOutboxPackage[],
    send: (command: string) => boolean | void | Promise<boolean | void>,
    manual = false,
  ): Promise<string[]> {
    let workspace = this.sent.get(workspaceKey);
    if (!workspace) {
      workspace = new Map();
      this.sent.set(workspaceKey, workspace);
    }
    const durableLedger = readDurableCollectLedger();

    for (const producer of zaicodeReadyProducers(packages)) {
      const command = zaicodeCollectCommand(producer);
      if (!command) {
        // Unknown role: never send a guessed command, and leave the generation
        // available for a valid manual route.
        continue;
      }
      const readyGenerations = packages
        .filter((entry) => entry.status === "ready" && entry.producer === producer)
        .map((entry) => entry.generation);
      // T-635: a generation with a terminal SAIPEN outcome is never collected
      // again -- "ready" in the OUTBOX is not proof of current eligibility.
      const generations = readyGenerations
        .filter((generation) => {
          const outcome = this.getCollectOutcome(workspaceKey, producer, generation);
          return !(outcome && ZAICODE_TERMINAL_COLLECT_OUTCOMES.has(outcome.status.toUpperCase()));
        })
        .sort();
      // A manual click may override a not-ready hold, never a consumed package:
      // when every ready generation is terminal there is nothing to send at all.
      if (generations.length === 0 && readyGenerations.length > 0) continue;
      let previous = workspace.get(producer);
      if (!previous) {
        previous = new Set();
        workspace.set(producer, previous);
      }
      const durableKey = `${workspaceKey}:${producer}`;
      const durableSent = durableLedger[durableKey] ?? [];
      for (const d of durableSent) {
        previous.add(d);
      }

      const fresh = generations.filter((generation) => !previous.has(generation));
      if (!manual && fresh.length === 0) continue;
      // Occupy generation in memory to prevent synchronous re-entry
      for (const generation of fresh) previous.add(generation);
      try {
        const result = await send(command);
        if (result !== false) {
          // T-565: durable dedupe of one dispatched generation. This records
          // Host ACK (EXECUTING), NOT SAIPEN terminal success; separate
          // outcome tracking owns the terminal transition.
          for (const generation of fresh) {
            this.markGenerationCollected(workspaceKey, producer, generation);
          }
          return [producer];
        }
      } catch (error) {
        for (const generation of fresh) previous.delete(generation);
        throw error;
      }
      // Send returned false or was rejected: release generation so it remains available
      for (const generation of fresh) previous.delete(generation);
      break;
    }
    return [];
  }
}

/** Shared across composers and their remounts; keyed by the existing workspace identity. */
export const zaicodeOutboxCollectGuard = new ZaicodeOutboxCollectGuard();

/** Roles a directory listing offers as SubSaipen instances (saihunt/, saiwiki/, ...). */
export function isZaicodeSubOutboxRole(entry: { name: string; type: string }): boolean {
  return entry.type === "directory" && !entry.name.startsWith(".") && entry.name !== "_shared";
}
