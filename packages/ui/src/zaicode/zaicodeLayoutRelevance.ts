import { useMemo } from "react";
import { useZaicodeProblipRunning } from "./zaicodeAudio.js";
import { useZaicodeProtrail } from "./protrail/zaicodeProtrailStore.js";
import { useZaicodeSoundSettings } from "./zaicodeSoundEvents.js";
import { useZaicodeTimers } from "./zaicodeTimerStore.js";
import { useZaicodeUsage } from "./zaicodeUsage.js";
import { useZaicodeWorkersSelector } from "./zaicodeWorkers.js";

/**
 * T-802: the tools that have something to show right now. It answers the
 * "while relevant" condition of the bars and puts the small mark on a group
 * whose tools are switched on, so folding a button away never hides that it is
 * on. Reads the stores the buttons already read; nothing here polls.
 */
export function useZaicodeRelevantTools(): ReadonlySet<string> {
  const usage = useZaicodeUsage((state) => state.mode !== "closed");
  const timers = useZaicodeTimers(
    (state) =>
      state.missed.length > 0 ||
      state.timers.some((timer) => timer.enabled) ||
      state.productivity.state === "running",
  );
  const mute = useZaicodeSoundSettings().muted;
  const workers = useZaicodeWorkersSelector(
    (state) => state.open || state.workers.some((worker) => worker.exitCode === null),
  );
  const problip = useZaicodeProblipRunning();
  const protrail = useZaicodeProtrail((state) => state.config.enabled);
  return useMemo(() => {
    const on = { usage, timers, mute, workers, problip, protrail };
    const ids = (Object.keys(on) as (keyof typeof on)[]).filter((id) => on[id]);
    // SAIMAIL answers for itself: its button draws nothing while there is no unread mail.
    return new Set<string>([...ids, "saimail"]);
  }, [usage, timers, mute, workers, problip, protrail]);
}
