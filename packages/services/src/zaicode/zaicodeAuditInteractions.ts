import { ServiceChannels } from "@zcode/shared";
import type { ZaicodeAuditInteractionRecord } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * The durable record of audit interactions a workflow policy resolved.
 *
 * Its own service rather than a method on the autopilot service because it has
 * two consumers that must see the same instance: the host's interaction guard,
 * which asks whether an interaction was already answered before a restart, and
 * the panel, which shows the campaign's automatic decisions as its event
 * history. Two journals over one file would each keep a private index and could
 * disagree about what was already resolved.
 *
 * Read is exposed to the UI; `record` is written only by the host guard, which
 * is the component that decides. Nothing here chooses an answer.
 */
export interface IZaicodeAuditInteractionJournal {
  /** True when this interaction id already has a resolution, from any process. */
  wasResolved(interactionId: string): boolean;
  /** Append one resolution. Durable before it returns. */
  record(entry: ZaicodeAuditInteractionRecord): void;
  /** Every readable entry, oldest first. */
  read(): ZaicodeAuditInteractionRecord[];
}

export const IZaicodeAuditInteractionJournal =
  createServiceDescriptor<IZaicodeAuditInteractionJournal>(
    ServiceChannels.ZaicodeAuditInteractions,
  );
