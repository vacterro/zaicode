import { useState } from "react";
import type { SaipenGoalAction, ZaicodeSaipen0Read, ZaicodeSaipenGoalChange } from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { useZaicodeSaipenRefresh, type ZaicodeSaipenSnapshot } from "./zaicodeSaipen.js";
import { useZaicodeBlockerSeen, useZaicodeSeenBlockers, zaicodeBlockerMark } from "./zaicodeSeenBlockers.js";

interface GoalBridge {
  changeZaicodeSaipenGoal?(change: ZaicodeSaipenGoalChange): Promise<ZaicodeSaipen0Read>;
}

function goalBridge(): GoalBridge | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as { zcode?: GoalBridge }).zcode;
}

const BUTTON =
  "h-6 border border-border px-2 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-50";
const BUTTON_ON = "border-[var(--zaicode-highlight,var(--color-warning))] bg-selected text-foreground";

/**
 * What the operator can do about a blocked goal: mark the block as seen (it
 * stops alarming until the reason changes), unblock it (`saipen goal resume`)
 * or close the goal (`saipen goal done`, recorded as the operator's decision).
 */
export function ZaicodeSaipenBlockerActions({
  saipen,
  workspacePath,
  workspaceIdentity,
  onAsk,
}: {
  saipen: ZaicodeSaipenSnapshot;
  workspacePath: string;
  workspaceIdentity?: string;
  /** A popover lies above the question and would cover its buttons: its host closes it here. */
  onAsk?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const text = (id: string, defaultMessage: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id, defaultMessage }, values);
  const [busy, setBusy] = useState(false);
  const refresh = useZaicodeSaipenRefresh(workspacePath, workspaceIdentity);
  const seen = useZaicodeBlockerSeen(saipen);
  const setSeen = useZaicodeSeenBlockers((state) => state.setSeen);
  const mark = zaicodeBlockerMark(saipen);
  const goalId = saipen.v1?.goal?.id;
  if (!mark || !goalId) return null;

  const change = async (action: SaipenGoalAction) => {
    const bridge = goalBridge();
    if (!bridge?.changeZaicodeSaipenGoal || busy) return;
    setBusy(true);
    try {
      if (action === "done") {
        onAsk?.();
        const confirmed = await useConfirmDialogStore.getState().requestConfirmation({
          title: text("zaicode.saipenTasks.closeConfirm", "Close this goal as done?"),
          description: text(
            "zaicode.saipenTasks.closeConfirmBody",
            "SAIPEN records that the operator closed the goal, even if its checks have not passed. Agents no longer continue it.",
          ),
          confirmLabel: text("zaicode.saipenTasks.close", "Done"),
        });
        if (!confirmed) return;
      }
      await bridge.changeZaicodeSaipenGoal({ projectPath: workspacePath, goalId, action });
      // The same reason coming back later is a new block: it has to show again.
      setSeen(mark, false);
      refresh();
    } catch (error) {
      toast(
        text("zaicode.saipenTasks.actionFailed", "SAIPEN did not change the goal: {reason}", {
          reason: error instanceof Error ? error.message : String(error),
        }),
        { variant: "warning" },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1" data-zaicode-saipen-blocker-actions="">
      <button
        type="button"
        className={seen ? `${BUTTON} ${BUTTON_ON}` : BUTTON}
        aria-pressed={seen}
        title={
          seen
            ? text("zaicode.saipenTasks.unseenTitle", "Marked as seen. Click: show this block in red again")
            : text("zaicode.saipenTasks.seenTitle", "I have seen it: no more red until the reason changes")
        }
        onClick={() => setSeen(mark, !seen)}
        data-zaicode-saipen-seen=""
      >
        {text("zaicode.saipenTasks.seen", "Seen")}
      </button>
      {goalBridge()?.changeZaicodeSaipenGoal ? (
        <>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            title={text("zaicode.saipenTasks.unblockTitle", "The reason is gone: SAIPEN opens the goal again and agents may continue it")}
            onClick={() => void change("unblock")}
            data-zaicode-saipen-unblock=""
          >
            {text("zaicode.saipenTasks.unblock", "Unblock")}
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            title={text("zaicode.saipenTasks.closeTitle", "Close this goal as done by your decision")}
            onClick={() => void change("done")}
            data-zaicode-saipen-close=""
          >
            {text("zaicode.saipenTasks.close", "Done")}
          </button>
        </>
      ) : null}
    </div>
  );
}
