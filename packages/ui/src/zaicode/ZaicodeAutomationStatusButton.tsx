import { useState } from "react";
import type { IZaicodeAuditService } from "@zcode/services";
import { CheckCheck, ChevronDown } from "lucide-react";
import { resolveZaicodeAutoPolicy } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import type { ZaicodeSessionBrief } from "./zaicodeContinue.js";
import { openZaicodeSession } from "./zaicodeSessionNav.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { ZaicodeProjectAutomationControls, reviewerPolicyOf } from "./ZaicodeReviewerSettings.js";

/**
 * Calm operator pass: ONE status button ("Auto: Off · Done 0 ▾") for the
 * sidebar automation trio. It reads at a glance (a dot: green = unseen DONE,
 * gold = automation on, grey = quiet) and opens one small panel holding the
 * AUTO + REV switches and the DONE inbox — the exact controls, handlers,
 * tooltips and data attributes that used to sit as three always-visible
 * big buttons. `sessionLine` labels each DONE row; `onOpenNextDone` is the
 * strip's existing next-unseen opener.
 */
export function ZaicodeAutomationStatusButton({
  audits,
  workspaceKey = "",
  projectName = "",
  done,
  interrupted,
  sessionLine,
  onOpenNextDone,
}: {
  audits: IZaicodeAuditService | null;
  workspaceKey?: string;
  projectName?: string;
  done: readonly ZaicodeSessionBrief[];
  interrupted: readonly ZaicodeSessionBrief[];
  sessionLine: (session: ZaicodeSessionBrief) => string;
  onOpenNextDone: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const auto = useZaicodeAuditStore();
  const key = workspaceKey.trim();
  const policy = resolveZaicodeAutoPolicy(auto, key);
  const rev = reviewerPolicyOf(auto, key);
  const on = policy.smartMode || rev.mode !== "off";
  const big =
    "flex min-h-9 h-auto min-w-0 items-center justify-center gap-1.5 border px-2 py-1 text-ui-sm font-semibold leading-tight disabled:cursor-default disabled:opacity-45";
  const openSession = (session: ZaicodeSessionBrief) => {
    setOpen(false);
    openZaicodeSession({
      sessionId: session.sessionId,
      title: session.title,
      workspacePath: session.workspacePath,
      ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
    });
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex min-h-9 w-full min-w-0 items-center justify-center gap-1.5 border px-2 py-1 text-ui-sm leading-tight hover:bg-hover",
            on || done.length > 0 ? "border-border text-foreground" : "border-border text-foreground-subtle",
          )}
          title={`Automation and finished work. Auto ${policy.smartMode ? "ON" : "OFF"} · Reviewer ${rev.mode === "off" ? "OFF" : rev.mode.toUpperCase()} · ${done.length} finished, not seen yet${interrupted.length > 0 ? ` · ${interrupted.length} interrupted` : ""}. Click: switches and the DONE inbox.`}
          aria-label={`Automation status: Auto ${policy.smartMode ? "on" : "off"}, Reviewer ${rev.mode}, ${done.length} done unseen. Open details.`}
          aria-expanded={open}
          data-zaicode-status-button=""
        >
          <span
            className={cn(
              "size-2 shrink-0",
              done.length > 0
                ? "bg-[var(--color-success)]"
                : on
                  ? "bg-[var(--zaicode-highlight,var(--color-warning))]"
                  : "bg-foreground-subtlest",
            )}
            aria-hidden="true"
          />
          <span className="truncate">
            Auto: {policy.smartMode ? "On" : "Off"} · Done {done.length}
            {interrupted.length > 0 ? ` · ‖${interrupted.length}` : ""}
          </span>
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="bottom" className="w-72 max-w-[90vw] gap-2 p-2">
        <div className="flex flex-col gap-1" data-zaicode-automation-controls>
          <ZaicodeProjectAutomationControls
            audits={audits}
            className={big}
            workspaceKey={workspaceKey}
            projectName={projectName}
          />
        </div>
        <div className="border-t border-border pt-1.5">
          <div className="flex items-center gap-1.5 px-1 pb-1 text-ui-xs text-foreground-subtle">
            <CheckCheck className="size-3.5 shrink-0" aria-hidden="true" />
            <span>
              DONE {done.length}
              {interrupted.length > 0 ? ` · ‖${interrupted.length} interrupted` : ""}
            </span>
          </div>
          {done.length === 0 && interrupted.length === 0 ? (
            <span className="px-1 text-ui-xs text-foreground-subtlest">
              Nothing new: every finished session has been seen.
            </span>
          ) : (
            <div className="flex flex-col">
              {done.map((session) => (
                <button
                  key={session.sessionId}
                  type="button"
                  className="truncate px-1 py-0.5 text-left text-ui-xs text-foreground hover:bg-hover"
                  onClick={() => openSession(session)}
                >
                  {sessionLine(session)}
                </button>
              ))}
              {interrupted.length > 0 ? (
                <>
                  <span className="mt-1 border-t border-border px-1 pt-1 text-ui-xs text-[#e0a03c]">
                    INTERRUPTED — cut off mid-turn, not DONE (CONTINUE ALL / ▶ continues them)
                  </span>
                  {interrupted.map((session) => (
                    <button
                      key={session.sessionId}
                      type="button"
                      className="truncate px-1 py-0.5 text-left text-ui-xs text-foreground hover:bg-hover"
                      onClick={() => openSession(session)}
                    >
                      ‖ {sessionLine(session)}
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          )}
          <button
            type="button"
            className={cn(
              big,
              "mt-1.5 w-full",
              done.length > 0
                ? "border-[var(--color-success)] text-[var(--color-success)] hover:bg-hover"
                : "border-border text-foreground-subtle",
            )}
            disabled={done.length === 0}
            title={
              done.length > 0
                ? `Open the next finished session you have not seen (oldest first):\n${done.map(sessionLine).join("\n")}`
                : "Nothing new: every finished session has been seen."
            }
            onClick={() => {
              if (onOpenNextDone()) setOpen(false);
            }}
            data-zaicode-next-done={done.length}
          >
            <CheckCheck className="size-4 shrink-0" />
            DONE
            <span className="tabular-nums">{done.length}</span>
            {interrupted.length > 0 ? (
              <span
                className="text-ui-xs font-normal text-[#e0a03c]"
                title={`${interrupted.length} interrupted (not DONE)`}
              >
                ‖{interrupted.length}
              </span>
            ) : null}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
