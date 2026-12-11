/**
 * T-620: the AI Director workspace INSIDE the ZAICODE main window.
 *
 * One surface, one Host. The monitoring console is the primary view and the
 * existing configuration page is its SETTINGS tab, so the operator never has
 * two competing Director interfaces. Nothing here owns execution: unmounting
 * this component leaves campaigns, jobs, sessions and evidence exactly as the
 * Host has them.
 */

import { useState } from "react";
import { ZaicodeAIDirectorPage } from "./ZaicodeAIDirectorPage.js";
import { ZaicodeDirectorLiveConsole } from "./ZaicodeDirectorLiveConsole.js";
import { useZaicodeDirectorAnyWatching } from "../useZaicodeDirectorWatching.js";

export function ZaicodeDirectorWorkspace({
  workspace,
}: {
  workspace: { workspaceKey: string; workspacePath: string };
}) {
  // T-647 / SAIHANDOFF-33 §15: the opening tab describes the WHOLE supervised
  // set, not just this workspace. An operator standing in an ordinary project
  // while other projects run must still land on LIVE.
  const watching = useZaicodeDirectorAnyWatching();
  // An explicit successful Start is the one navigation event: it switches the
  // console to LIVE. A live refresh never moves the operator's chosen tab.
  const [liveRequestId, setLiveRequestId] = useState(0);
  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      data-zaicode-director-workspace
    >
      <ZaicodeDirectorLiveConsole
        initialTab={watching ? "LIVE" : "SETTINGS"}
        tabRequest={liveRequestId > 0 ? { tab: "LIVE", requestId: liveRequestId } : null}
        settingsSlot={
          <ZaicodeAIDirectorPage
            workspace={workspace}
            onStarted={() => setLiveRequestId((current) => current + 1)}
          />
        }
      />
    </div>
  );
}
