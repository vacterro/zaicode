import {
  zaicodeAutoGoalTailFor,
  useZaicodeAutoGoalTailVersion,
} from "@/zaicode/zaicodeAutoGoalTail.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { Goal, Send, TriangleAlert } from "lucide-react";

/**
 * T-482 (SRC-345): the target-isolated readout of the armed Auto Goal tail.
 *
 * One short mark per target, beside the Auto Goal switch it belongs to. It shows
 * only THIS target's tail: `pending` (armed, waiting for the user work to drain),
 * `in_flight` (going out now) or `waiting_operator` (a real SAIPEN refusal parked
 * it -- the operator's to clear). A goal paused for the queue or the session has
 * its own note elsewhere; this never borrows that language.
 *
 * T-826: only `waiting_operator` keeps its word, and drops it when the row is short. "Armed" and "sending"
 * are states nobody acts on; as words they took the width of a whole button next to Send.
 */
export function ZaicodeAutoGoalTailChip({
  projectKey,
  sessionId,
}: {
  projectKey: string;
  sessionId: string | null;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  useZaicodeAutoGoalTailVersion();
  const tail = zaicodeAutoGoalTailFor(projectKey, sessionId);
  if (!tail) return null;
  const label =
    tail.state === "waiting_operator"
      ? fmt("zaicode.autoGoalTailChip.needsYou")
      : tail.state === "in_flight"
        ? fmt("zaicode.autoGoalTailChip.sending")
        : fmt("zaicode.autoGoalTailChip.armed");
  const needsYou = tail.state === "waiting_operator";
  const Icon = needsYou ? TriangleAlert : tail.state === "in_flight" ? Send : Goal;
  return (
    <span
      role="img"
      aria-label={label}
      data-zaicode-auto-goal-tail={tail.state}
      data-zaicode-auto-goal-tail-reason={tail.reason}
      {...(needsYou ? { "data-composer-collapse-priority": "5" } : {})}
      title={tail.reason ? `${label} · ${tail.reason}` : label}
      className={cn(
        "group/tail flex shrink-0 items-center gap-1 text-ui-xs",
        needsYou ? "text-warning" : "text-foreground-subtlest",
      )}
    >
      <Icon aria-hidden="true" className="size-3" />
      {needsYou ? (
        <span className="group-data-[composer-compact=true]/tail:hidden">{label}</span>
      ) : null}
    </span>
  );
}
