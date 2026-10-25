import type { TraceContext, TurnAttachment, TurnInputIntentMetadata } from "../deps.js";
import { SessionEventType, createSessionEvent } from "../deps.js";
import { measureUtf8Bytes, previewInput } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { persistSessionInputUpdates } from "./steering.js";

/**
 * T-425 (SAIHANDOFF workstream 2): replace a STILL-QUEUED item's attachments.
 *
 * A queued item has TWO carriers, and they are read by different consumers:
 *
 * - `intent.attachmentRefs` (and the ledger row it mirrors) is what a cold
 *   restart replays and what the v4 projection shows before promotion.
 * - `PendingTurnInput.attachments` is the already-mapped `TurnAttachment[]` a
 *   live inline drain resolves, so it is the bytes the model would actually get
 *   for a guide item.
 *
 * Writing only the first is the cosmetic change this campaign forbids: the
 * replace would report success while a live guide drain still reads the old
 * files. Core cannot map refs itself -- decoding inline text and verifying
 * sha256 need the bootstrap ports -- so the caller passes the mapped array and
 * this method requires both carriers to move together.
 *
 * The refusal rule is T-394's, for the same reason: a reserved/promoting item
 * already belongs to an in-flight dispatch, so replacing its bytes would put
 * new content behind a reservation that promised the old ones.
 *
 * The refs must already be durable. A replace that accepted a bare local path
 * would silently downgrade an item T-419 just made recoverable.
 */
export async function replaceQueueItemAttachments(
  this: AgentRuntimeInternal,
  options: {
    pendingInputId: string;
    attachmentRefs: NonNullable<TurnInputIntentMetadata["attachmentRefs"]>;
    /** The same attachments, already mapped through the protocol boundary. */
    attachments: TurnAttachment[];
    traceContext: TraceContext;
  },
): Promise<boolean> {
  if (this.pendingInputReservations.has(options.pendingInputId)) return false;
  if (!options.attachmentRefs.every(isDurableAttachmentRef)) return false;
  // One ref must produce one attachment; a shorter array would silently drop a
  // file the ledger still promises.
  if (options.attachments.length !== options.attachmentRefs.length) return false;
  const activeTurn = this.activeTurn;
  const pendingInput = activeTurn?.pendingInputs.find((item) => item.id === options.pendingInputId);
  if (!activeTurn || !pendingInput) {
    const projection = await this.rebuildProjection();
    const held = projection.pendingSteerInputs.find(
      (item) => item.pendingInputId === options.pendingInputId,
    );
    if (!held) return false;
    // A resurrected reservation after the await means a dispatch started while
    // this call was reading; the same guard the edit path re-checks.
    if (this.pendingInputReservations.has(options.pendingInputId)) return false;
    // intent is the only carrier an attachment ref has: without it the ledger
    // write below would match nothing and the recovery path would keep reading
    // the old bytes while this call reported success.
    if (!held.intent) return false;
    await persistSessionInputUpdates(this, [
      { id: held.pendingInputId, attachments: options.attachmentRefs },
    ]);
    const intent = { ...held.intent, attachmentRefs: options.attachmentRefs };
    const event = createSessionEvent(
      SessionEventType.TurnSteerQueued,
      this.sessionId,
      {
        pendingInputId: held.pendingInputId,
        input: held.input,
        inputPreview: previewInput(held.input),
        inputSize: measureUtf8Bytes(held.input),
        ...(held.commandKind ? { commandKind: held.commandKind } : {}),
        intent,
        ...(held.toolDisallowlist
          ? { toolDisallowlist: held.toolDisallowlist as readonly string[] }
          : {}),
        queueLength: projection.pendingSteerInputs.length,
        targetTurnId: held.targetTurnId,
      },
      {
        traceId: options.traceContext.traceId,
        turnId: held.targetTurnId,
      },
    );
    await this.appendEvent(event, options.traceContext);
    return true;
  }
  const delivery = pendingInput.delivery ?? pendingInput.intent?.admittedDelivery;
  // Admission never admits an attachment-bearing guide: `admitPrompt` routes any
  // input with attachments to `queue`, and the protocol bridge records
  // `guide.attachmentsUnsupported` when it falls one back. Adding files to a
  // guide here would create a delivery state no admission path has ever
  // validated, and the next inline drain would send them mid-turn. Refuse the
  // state rather than invent it.
  if (delivery === "guide") return false;
  // Same reasoning as the held branch: without intent the re-emitted event
  // cannot carry the new refs into the projection.
  if (!pendingInput.intent) return false;
  await persistSessionInputUpdates(this, [
    { id: pendingInput.id, attachments: options.attachmentRefs },
  ]);
  // The item stays where it is: same id, same array slot, both carriers move.
  // Copy both arrays: runtime state must never alias a caller's array, or a
  // later mutation outside this method would change bytes already accepted.
  const refs = [...options.attachmentRefs];
  const mapped = [...options.attachments];
  pendingInput.intent = { ...pendingInput.intent, attachmentRefs: refs };
  pendingInput.attachments = mapped;
  const event = createSessionEvent(
    SessionEventType.TurnSteerQueued,
    this.sessionId,
    {
      pendingInputId: pendingInput.id,
      queryId: pendingInput.queryId,
      input: pendingInput.input,
      inputPreview: previewInput(pendingInput.input),
      inputSize: measureUtf8Bytes(pendingInput.input),
      ...(pendingInput.commandKind ? { commandKind: pendingInput.commandKind } : {}),
      ...(pendingInput.delivery ? { delivery: pendingInput.delivery } : {}),
      ...(pendingInput.inputPresentation
        ? { inputPresentation: pendingInput.inputPresentation }
        : {}),
      intent: pendingInput.intent,
      ...(pendingInput.toolDisallowlist
        ? { toolDisallowlist: pendingInput.toolDisallowlist as readonly string[] }
        : {}),
      queueLength: activeTurn.pendingInputs.length,
      targetTurnId: activeTurn.turnId,
    },
    {
      traceId: activeTurn.traceContext.traceId,
      turnId: activeTurn.turnId,
    },
  );
  await this.appendEvent(event, options.traceContext);
  return true;
}

/**
 * T-425: the durability contract a queue replacement must satisfy, mirroring
 * the UI predicate (`isDurableQueueAttachment`). `data:` carries its own bytes;
 * a URI ref is durable only with a `sha256:<hex>` promise. A bare local path is
 * never durable -- it is exactly the shape T-419 proved can vanish.
 */
function isDurableAttachmentRef(ref: { ref?: string; sha256?: string }): boolean {
  const value = ref?.ref;
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("data:")) return true;
  if (!/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(value)) return false;
  return typeof ref.sha256 === "string" && /^sha256:[0-9a-f]{64}$/.test(ref.sha256);
}
