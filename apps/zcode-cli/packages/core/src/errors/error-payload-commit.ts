import {
  isTurnCommitProvenance,
  worseTurnCommitProvenance,
  type TurnCommitProvenance,
} from "@zcode/shared";
import type { TurnCommitFacts } from "../runtime/helpers/turn-commit-facts.js";
import type { ErrorAttribution } from "@zcode/contracts";

/**
 * T-501: fold the core's committed-effect facts into the attribution the adapter
 * already produced. The adapter's provenance stays the floor rather than being
 * replaced: it reports on the request it saw fail, while the core's fold spans the
 * whole turn, so the more consequential of the two is the honest answer and neither
 * may quietly downgrade the other.
 */
export function mergeCommitFacts(
  attribution: ErrorAttribution | undefined,
  facts: TurnCommitFacts,
): ErrorAttribution {
  const provenance =
    facts.commitProvenance === undefined
      ? attribution?.commitProvenance
      : worseTurnCommitProvenance(attribution?.commitProvenance, facts.commitProvenance);
  return {
    ...attribution,
    ...(provenance !== undefined ? { commitProvenance: provenance } : {}),
    ...(facts.durableRecoveryAnchorId !== undefined
      ? { durableRecoveryAnchorId: facts.durableRecoveryAnchorId }
      : {}),
    ...(facts.awaitingToolResultReconciliation !== undefined
      ? { awaitingToolResultReconciliation: facts.awaitingToolResultReconciliation }
      : {}),
    ...(facts.reconciliationState !== undefined
      ? { reconciliationState: facts.reconciliationState }
      : {}),
  };
}

/**
 * T-501: read the commit vocabulary through the shared guard rather than a local
 * list. A value this build does not know (a newer CLI's provenance on an older
 * reader) is dropped, never coerced to a false or to UNKNOWN_SIDE_EFFECT -- an
 * absent fact and a proven one must not read the same.
 */
export function selectContextCommitProvenance(
  contexts: readonly Record<string, unknown>[],
): TurnCommitProvenance | undefined {
  for (const context of contexts) {
    const value = (context as Record<string, unknown>).commitProvenance;
    if (isTurnCommitProvenance(value)) return value;
  }
  return undefined;
}
