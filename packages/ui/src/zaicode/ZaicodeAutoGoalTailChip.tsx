import { zaicodeAutoGoalTailFor, useZaicodeAutoGoalTailVersion } from "@/zaicode/zaicodeAutoGoalTail.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";

/**
 * T-482 (SRC-345): the target-isolated readout of the armed Auto Goal tail.
 *
 * One short mark per target, beside the Auto Goal switch it belongs to. It shows
 * only THIS target's tail: `pending` (armed, waiting for the user work to drain),
 * `in_flight` (going out now) or `waiting_operator` (a real SAIPEN refusal parked
 * it -- the operator's to clear). A goal paused for the queue or the session has
 * its own note elsewhere; this never borrows that language.
 */
export function ZaicodeAutoGoalTailChip({
  projectKey,
  sessionId,
}: {
  projectKey: string;
  sessionId: string | null;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  useZaicodeAutoGoalTailVersion();
  const tail = zaicodeAutoGoalTailFor(projectKey, sessionId);
  if (!tail) return null;
  const label =
    tail.state === "waiting_operator"
      ? fmt("zaicode.autoGoalTailChip.needsYou")
      : tail.state === "in_flight"
        ? fmt("zaicode.autoGoalTailChip.sending")
        : fmt("zaicode.autoGoalTailChip.armed");
  return (
    <span
      data-zaicode-auto-goal-tail={tail.state}
      data-zaicode-auto-goal-tail-reason={tail.reason}
      title={tail.reason}
      className={cn(
        "shrink-0 text-ui-xs",
        tail.state === "waiting_operator" ? "text-warning" : "text-foreground-subtlest",
      )}
    >
      {label}
    </span>
  );
}
