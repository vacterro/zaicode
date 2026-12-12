import { resolveWorkspaceKey } from "@zcode/shared";
import {
  isZaicodeSubOutboxRole,
  parseZaicodeOutbox,
  zaicodeOutboxCounts,
  zaicodeReadyProducers,
  zaicodeCollectCommand,
  ZAICODE_SAIPEN_COLLECT_PRODUCERS,
  ZAICODE_SUB_COLLECT_ROLES,
  type ZaicodeOutboxPackage,
} from "./zaicodeSubOutbox.js";

export {
  zaicodeCollectCommand,
  ZAICODE_SAIPEN_COLLECT_PRODUCERS,
  ZAICODE_SUB_COLLECT_ROLES,
};
import type { ZaicodeSubOutboxSnapshot } from "./useZaicodeSubOutbox.js";

const OUTBOX_BYTES = 131072;
const POLL_MS = 5000;

export type ZaicodeOutboxReadErrorKind = "missing" | "permission" | "invalid" | "io";

export type ZaicodeOutboxFileError = import("./useZaicodeSubOutbox.js").ZaicodeOutboxFileError;

interface ReadTextResult {
  content: string;
  totalBytes: number;
}

interface OutboxFileService {
  readdir(params: { path: string; includeHidden: boolean }): Promise<Array<{ name: string; type: string }>>;
  readTextFile(params: { path: string; length: number }): Promise<ReadTextResult>;
}

interface Clock {
  setTimeout(callback: () => void, delay: number): number;
  clearTimeout(handle: number): void;
  /** Wall clock for the absence backoff; `Date.now` when the clock has none. */
  now?(): number;
}

/**
 * SRC-610:R009: a project with no `.saipen/extensions/subs/` is re-listed this
 * rarely. Every sweep used to readdir it and fail with ENOENT again.
 */
export const ZAICODE_HOST_OUTBOX_MISSING_RECHECK_MS = 60_000;

function classifyReadError(error: unknown): ZaicodeOutboxReadErrorKind {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  if (code === "EACCES" || code === "EPERM") return "permission";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/\bENOENT\b|no such file|not found/i.test(message)) return "missing";
  if (/\bEACCES\b|\bEPERM\b|permission denied/i.test(message)) return "permission";
  return "io";
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? "")).trim() || "unknown error";
}

/**
 * Host-owned read model for SubSAIPEN OUTBOX.
 *
 * T-565: discovery is driven by the background supervisor's project sweep, not
 * by a mounted ChatPromptEditor or document visibility. One read per project
 * per sweep; unchanged generations are projected but not re-read.
 */
export class HostOutboxReadModel {
  private snapshot: ZaicodeSubOutboxSnapshot | null = null;
  private lastError: string | null = null;
  /** Until when a known-absent subs root is answered from the cached snapshot. */
  private missingUntil = 0;

  constructor(
    private readonly workspacePath: string,
    private readonly fileService: OutboxFileService,
    private readonly clock: Clock,
  ) {}

  get currentSnapshot(): ZaicodeSubOutboxSnapshot | null {
    return this.snapshot;
  }

  /** Call from a Host-owned sweep. Does not consult document.visibilityState. */
  async readOnce(): Promise<ZaicodeSubOutboxSnapshot> {
    const root = `${this.workspacePath.replace(/[\\/]+$/, "")}/.saipen/extensions/subs`;
    const now = this.clock.now?.() ?? Date.now();
    if (this.snapshot && now < this.missingUntil) return this.snapshot;
    try {
      const roles = (await this.fileService.readdir({ path: root, includeHidden: true })).filter(
        isZaicodeSubOutboxRole,
      );
      const retainedErrors = this.snapshot?.fileErrors ?? [];
      const packages: ZaicodeOutboxPackage[] = [];
      const fileErrors: ZaicodeOutboxFileError[] = [];
      for (const role of roles) {
        try {
          const slice = await this.fileService.readTextFile({
            path: `${root}/${role.name}/kitchen/OUTBOX.md`,
            length: OUTBOX_BYTES,
          });
          if (slice.content.length > 0) packages.push(...parseZaicodeOutbox(slice.content));
          else fileErrors.push({ role: role.name, kind: "missing", message: "missing" });
        } catch (error) {
          const kind = classifyReadError(error);
          const retained = retainedErrors.find((entry) => entry.role === role.name && entry.kind === kind);
          fileErrors.push(
            retained ?? { role: role.name, kind, message: messageOf(error) },
          );
        }
      }
      this.lastError = null;
      this.snapshot = {
        packages,
        counts: zaicodeOutboxCounts(packages),
        producers: zaicodeReadyProducers(packages),
        ...(fileErrors.length ? { fileErrors } : {}),
      };
      return this.snapshot;
    } catch (error) {
      const missing = classifyReadError(error) === "missing";
      this.missingUntil = missing ? now + ZAICODE_HOST_OUTBOX_MISSING_RECHECK_MS : 0;
      this.lastError = messageOf(error);
      this.snapshot = {
        packages: [],
        counts: zaicodeOutboxCounts([]),
        producers: [],
        ...(missing ? {} : { readError: this.lastError }),
      };
      return this.snapshot;
    }
  }

  /** Host sweep cadence helper for runtimes without a native Host sweep surface. */
  start(onTick: () => void): () => void {
    let timer = this.clock.setTimeout(() => void onTick(), POLL_MS);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.clock.clearTimeout(timer);
    };
  }
}

const models = new Map<string, HostOutboxReadModel>();

export function acquireHostOutboxReadModel(
  workspacePath: string,
  fileService: OutboxFileService,
  clock: Clock = globalThis as unknown as Clock,
  workspaceIdentity?: string,
): HostOutboxReadModel {
  const key = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  let model = models.get(key);
  if (!model) {
    model = new HostOutboxReadModel(workspacePath, fileService, clock);
    models.set(key, model);
  }
  return model;
}

export function readHostOutboxSnapshot(
  workspacePath: string,
  workspaceIdentity?: string,
): ZaicodeSubOutboxSnapshot | null {
  const key = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  return models.get(key)?.currentSnapshot ?? null;
}

export type ZaicodeCollectOutcomeStatus =
  | "EXECUTING"
  | "INTAKE_ACCEPTED"
  | "TERMINAL_SUCCESS"
  | "REFUSED"
  | "UNKNOWN_OUTCOME";

export interface ZaicodeCollectOutcome {
  status: ZaicodeCollectOutcomeStatus;
  terminal: boolean;
  reason: string | null;
}

/**
 * T-565 F4: the Host ACK starts execution; only an authoritative SAIPEN
 * terminal result marks the generation collected. Stale and authority
 * refusals are terminal for this generation without a model turn.
 */
export function zaicodeCollectOutcomeFor(code: string, reason?: string): ZaicodeCollectOutcome {
  const message = reason?.trim() || code;
  if (code === "HOST_ACCEPTED") return { status: "EXECUTING", terminal: false, reason: message };
  if (code === "INTAKE_ACCEPTED" || code === "SAIPEN_INTAKE_ACCEPTED")
    return { status: "INTAKE_ACCEPTED", terminal: false, reason: message };
  if (code === "TERMINAL_SUCCESS")
    return { status: "TERMINAL_SUCCESS", terminal: true, reason: message };
  if (/STALE/i.test(code)) return { status: "REFUSED", terminal: true, reason: message };
  if (/INVALID_ROLE|REFUSED|AUTHORITY|EXPLICIT_POLICY/i.test(code))
    return { status: "REFUSED", terminal: true, reason: message };
  return { status: "UNKNOWN_OUTCOME", terminal: false, reason: message };
}

export function zaicodeIsCollectTerminalOutcome(outcome: ZaicodeCollectOutcome): boolean {
  return outcome.terminal;
}

export function zaicodeCanDispatchCollect(input: {
  workspaceKey: string;
  smartMode: boolean;
  /** Auto Collect preference; OFF unless the operator turned it on. */
  autoCollect?: boolean;
  autoProjects?: Record<string, Partial<{ smartMode: boolean; autoCollect: boolean }>>;
  manual: boolean;
}): boolean {
  // T-628: the explicit COLLECT action is the operator's own dispatch and
  // never asks either automatic preference.
  if (input.manual) return true;
  const project = input.autoProjects?.[input.workspaceKey];
  const autoOn = project?.smartMode ?? input.smartMode;
  const collectOn = project?.autoCollect ?? input.autoCollect === true;
  // Automatic collect needs both: AUTO runs the project, Auto Collect adds the
  // OUTBOX submission. Neither switch implies the other.
  return autoOn && collectOn;
}
