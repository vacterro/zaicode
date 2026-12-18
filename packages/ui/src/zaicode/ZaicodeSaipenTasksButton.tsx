import { useState, type CSSProperties } from "react";
import { ChevronDown } from "lucide-react";
import { saipenV1ObjectiveLine, type SaipenV1Task } from "@zcode/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { openZaicodeSaipenView } from "./zaicodeActions.js";
import { ZaicodeSaipenBlockerActions } from "./ZaicodeSaipenBlockerActions.js";
import type { ZaicodeSaipenSnapshot } from "./zaicodeSaipenModel.js";
import { useZaicodeBlockerSeen } from "./zaicodeSeenBlockers.js";

const STATUS_ORDER: Record<string, number> = { active: 0, todo: 1, blocked: 2, done: 3 };
const STATUS_MARK: Record<string, string> = { active: "▶", todo: "○", blocked: "■", done: "✓" };
const STATUS_CLASS: Record<string, string> = {
  active: "text-[var(--zaicode-highlight,var(--color-warning))]",
  todo: "text-foreground",
  blocked: "text-destructive",
  done: "text-foreground-subtlest",
};

/** SAIPEN's own order: active first, then todo in `task_order`, blocked, done (newest first). */
export function zaicodeSaipenTaskRows(tasks: readonly SaipenV1Task[], order: readonly string[]): SaipenV1Task[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...tasks].sort((left, right) => {
    const byStatus = (STATUS_ORDER[left.status] ?? 4) - (STATUS_ORDER[right.status] ?? 4);
    if (byStatus !== 0) return byStatus;
    if (left.status === "done") return (right.closed ?? right.updated).localeCompare(left.closed ?? left.updated);
    return (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER);
  });
}

/**
 * The composer's goal chip: the goal state and task progress at a glance; a
 * click opens the goal, its next step and every task with its state.
 */
export function ZaicodeSaipenTasksButton({
  saipen,
  workspacePath,
  workspaceIdentity,
  chipStyle,
  readiness,
  title,
}: {
  saipen: ZaicodeSaipenSnapshot;
  workspacePath: string;
  workspaceIdentity?: string;
  chipStyle?: CSSProperties;
  readiness?: string;
  title?: string;
}) {
  const { intl } = useZCodeIntl();
  const text = (id: string, defaultMessage: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id, defaultMessage }, values);
  const [open, setOpen] = useState(false);
  const blockerSeen = useZaicodeBlockerSeen(saipen);
  const v1 = saipen.v1;
  const total = saipen.counts.doing + saipen.counts.todo + saipen.counts.done + saipen.counts.blocked;
  const rows = v1 ? zaicodeSaipenTaskRows(v1.tasks, v1.taskOrder) : [];
  const shownDone = 5;
  const done = rows.filter((task) => task.status === "done");
  const visible = [...rows.filter((task) => task.status !== "done"), ...done.slice(0, shownDone)];
  const objective = v1?.goal ? saipenV1ObjectiveLine(v1.goal) : null;
  const pending = v1?.inbox.pending.length ?? 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-6 min-w-0 max-w-64 shrink items-center gap-1 border border-border px-1.5 text-ui-xs tabular-nums text-foreground hover:bg-hover"
          style={chipStyle}
          data-zaicode-readiness={readiness}
          data-zaicode-saipen-tasks=""
          title={title}
          aria-expanded={open}
          aria-label={text("zaicode.saipenTasks.aria", "SAIPEN goal and tasks")}
        >
          <span className="shrink-0" data-zaicode-phase-word>
            {saipen.readError ? "SAIPEN ?" : saipen.phase}
          </span>
          {saipen.task ? (
            <span className="min-w-0 truncate" data-zaicode-phase-task>
              · {saipen.task}
            </span>
          ) : null}
          {total > 0 ? (
            <span className="shrink-0 text-foreground-subtlest">
              {saipen.counts.done}/{total}
            </span>
          ) : null}
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-[28rem] max-w-[92vw] gap-2 rounded-none p-2 text-ui-xs">
        {saipen.readError ? (
          <div className="text-destructive" data-zaicode-saipen-read-error="">
            {text("zaicode.saipenTasks.readError", "SAIPEN did not answer: {reason}", { reason: saipen.readError })}
          </div>
        ) : null}
        {v1 ? (
          <>
            <div className="flex flex-col gap-0.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold text-foreground">
                  {text("zaicode.saipenTasks.goal", "Goal")} · {saipen.phase}
                </span>
                {v1.goal ? <span className="text-foreground-subtlest">{v1.goal.id}</span> : null}
              </div>
              <div className="whitespace-pre-wrap break-words text-foreground" data-zaicode-saipen-objective="">
                {objective || text("zaicode.saipenTasks.noGoal", "No goal. Set one with saipen goal set.")}
              </div>
              {saipen.blocker ? (
                <>
                  <div className={`break-words ${blockerSeen ? "text-foreground-subtle" : "text-destructive"}`}>
                    {text("zaicode.saipenTasks.blocked", "Blocked: {reason}", { reason: saipen.blocker })}
                  </div>
                  <ZaicodeSaipenBlockerActions
                    saipen={saipen}
                    workspacePath={workspacePath}
                    workspaceIdentity={workspaceIdentity}
                    onAsk={() => setOpen(false)}
                  />
                </>
              ) : null}
              {saipen.nextAction ? (
                <div className="break-words text-foreground-subtle">
                  {text("zaicode.saipenTasks.next", "Next: {next}", { next: saipen.nextAction })}
                </div>
              ) : null}
              {v1.layout ? (
                <div className="text-foreground-subtle" data-zaicode-saipen-layout="">
                  {text("zaicode.saipenTasks.layout", "Store layout: {layout}", { layout: v1.layout })}
                </div>
              ) : null}
              {pending > 0 ? (
                <div className="text-[var(--zaicode-highlight,var(--color-warning))]">
                  {text("zaicode.saipenTasks.inbox", "Inbox: {count} handoff(s) waiting", { count: pending })}
                </div>
              ) : null}
            </div>
            <div className="border-t border-border pt-1">
              <div className="mb-0.5 font-semibold text-foreground">
                {text("zaicode.saipenTasks.tasks", "Tasks")}{" "}
                <span className="font-normal text-foreground-subtlest">
                  {text(
                    "zaicode.saipenTasks.counts",
                    "{active} active · {todo} todo · {blocked} blocked · {done} done",
                    {
                      active: saipen.counts.doing,
                      todo: saipen.counts.todo,
                      blocked: saipen.counts.blocked,
                      done: saipen.counts.done,
                    },
                  )}
                </span>
              </div>
              {visible.length === 0 ? (
                <div className="text-foreground-subtlest">{text("zaicode.saipenTasks.none", "No tasks yet.")}</div>
              ) : (
                <ul className="flex max-h-72 flex-col overflow-y-auto" data-zaicode-saipen-task-list="">
                  {visible.map((task) => (
                    <li
                      key={task.id}
                      className="flex min-w-0 items-baseline gap-1.5 py-px"
                      data-zaicode-saipen-task={task.id}
                      data-zaicode-saipen-task-status={task.status}
                      title={[task.title, task.progress, task.blocked].filter(Boolean).join("\n")}
                    >
                      <span className={`w-3 shrink-0 text-center ${STATUS_CLASS[task.status] ?? ""}`}>
                        {STATUS_MARK[task.status] ?? "?"}
                      </span>
                      <span className="w-9 shrink-0 tabular-nums text-foreground-subtle">{task.id}</span>
                      <span className={`min-w-0 truncate ${STATUS_CLASS[task.status] ?? ""}`}>{task.title}</span>
                    </li>
                  ))}
                  {done.length > shownDone ? (
                    <li className="pl-5 text-foreground-subtlest">
                      {text("zaicode.saipenTasks.moreDone", "+{count} more done", { count: done.length - shownDone })}
                    </li>
                  ) : null}
                </ul>
              )}
            </div>
          </>
        ) : null}
        <button
          type="button"
          className="self-end border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
          onClick={() => {
            setOpen(false);
            openZaicodeSaipenView(workspacePath, workspaceIdentity);
          }}
        >
          {text("zaicode.saipenTasks.openPane", "Open SAIPEN pane")}
        </button>
      </PopoverContent>
    </Popover>
  );
}
