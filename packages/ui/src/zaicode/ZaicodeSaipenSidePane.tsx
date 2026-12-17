/* eslint-disable max-lines -- ZAICODE SAIPEN side pane renders every section of one saipen.v1 snapshot. */
import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { ZAICODE_WAITING_COLOR, isZaicodeHumanBlocker, saipenV1ObjectiveLine } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { useZaicodeSaipen, useZaicodeSaipenRefresh } from "./zaicodeSaipen.js";
import { useZaicodeSaipenTurnOn } from "./ZaicodeSaipenSwitchMenu.js";
import { useZaicodeSaipenOn } from "./zaicodeSaipenSwitch.js";
import { useZaicodeSecondNow } from "./zaicodeSecondClock.js";
import { useZaicodeProjectRuntime, zaicodeSaipenHeadline } from "./zaicodeProjectRuntime.js";
import { saipenBoardShares } from "./zaicodeSaipenModel.js";
import { ZaicodeSaipenBlockerActions } from "./ZaicodeSaipenBlockerActions.js";
import { zaicodeSaipenTaskRows } from "./ZaicodeSaipenTasksButton.js";
import { useZaicodeRunningSessions } from "./zaicodeSidebarPrefs.js";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import { ZAICODE_SAIPEN_PANEL_LEVELS, useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * SAIPEN view for the right side pane: what `saipen json` says about the
 * active project -- the goal, the checkpoint, the tasks, the memory, the
 * inbox, the evidence and the style. Read-only: agents and the operator
 * change the store through the `saipen` CLI.
 *
 * T-802: how much of it shows is the operator's choice. Summary: goal state,
 * task, progress, blocker and the next step. Operational: plus the goal, the
 * open tasks and the checkpoint. Technical: every section, with the search.
 */
const OPEN_KEY = "zaicode-saipen-pane-open-v1";
type PaneSection = "goal" | "checkpoint" | "tasks" | "done" | "memory" | "inbox" | "evidence" | "style";
const DEFAULT_OPEN: Record<PaneSection, boolean> = {
  goal: true,
  checkpoint: true,
  tasks: true,
  done: false,
  memory: false,
  inbox: true,
  evidence: false,
  style: false,
};

function readOpen(): Record<PaneSection, boolean> {
  try {
    return { ...DEFAULT_OPEN, ...(JSON.parse(readZaicodeSetting(OPEN_KEY) ?? "{}") as object) };
  } catch {
    return { ...DEFAULT_OPEN };
  }
}

const STATUS_COLOR: Record<string, string> = {
  active: "var(--zaicode-highlight, var(--color-warning))",
  todo: "var(--color-foreground)",
  blocked: "var(--color-destructive)",
  done: "var(--color-success)",
};
const STATUS_GLYPH: Record<string, string> = { active: "▶", todo: "☐", blocked: "⛔", done: "☑" };

function isoAge(
  iso: string | null,
  now: number,
  fmt: (id: string, values?: Record<string, string | number>) => string,
): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return fmt("zaicode.saipenPane.ageSecondsAgo", { seconds });
  if (seconds < 3600) return fmt("zaicode.saipenPane.ageMinutesAgo", { minutes: Math.round(seconds / 60) });
  if (seconds < 86_400) return fmt("zaicode.saipenPane.ageHoursAgo", { hours: Math.round(seconds / 3600) });
  return fmt("zaicode.saipenPane.ageDaysAgo", { days: Math.round(seconds / 86_400) });
}

function SectionHeader({
  open,
  onToggle,
  title,
  right,
}: {
  open: boolean;
  onToggle: () => void;
  title: ReactNode;
  right?: ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="flex items-center gap-1 border-b border-border bg-card px-2 py-0.5 text-[10px] tracking-wide text-foreground-subtle">
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-foreground"
        onClick={onToggle}
        aria-expanded={open}
      >
        <Chevron className="size-3 shrink-0" />
        {title}
      </button>
      {right}
    </div>
  );
}

function Lines({ items, empty }: { items: readonly string[]; empty?: string }) {
  if (items.length === 0) return empty ? <div className="text-foreground-subtlest">{empty}</div> : null;
  return (
    <ul className="flex flex-col gap-px">
      {items.map((item, index) => (
        <li key={`${index}:${item}`} className="break-words text-foreground-subtle">
          · {item}
        </li>
      ))}
    </ul>
  );
}

export function ZaicodeSaipenSidePane({
  workspacePath,
  workspaceIdentity,
  className,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const text = (id: string, defaultMessage: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id, defaultMessage }, values);
  const saipen = useZaicodeSaipen(workspacePath, workspaceIdentity);
  const saipenOn = useZaicodeSaipenOn(workspacePath, workspaceIdentity);
  const turnSaipenOn = useZaicodeSaipenTurnOn({ workspacePath, workspaceIdentity });
  const recheck = useZaicodeSaipenRefresh(workspacePath, workspaceIdentity);
  const runtime = useZaicodeProjectRuntime(workspacePath, workspaceIdentity, saipen);
  const headline = zaicodeSaipenHeadline(saipen);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const projectWorking = useZaicodeRunningSessions((state) =>
    state.sessions.some((session) => session.workspaceKey === workspaceKey),
  );
  const [open, setOpen] = useState(readOpen);
  const [findQuery, setFindQuery] = useState("");
  const level = useZaicodeUiPrefs((state) => state.saipenPanelLevel);
  const updateUiPrefs = useZaicodeUiPrefs((state) => state.update);
  const technical = level === "technical";
  const operational = level !== "summary";
  // SRC-610:R001: the window's one shared, visibility-aware clock.
  const now = useZaicodeSecondNow(true);
  const projectName = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspacePath;

  const toggle = (section: PaneSection) =>
    setOpen((current) => {
      const next = { ...current, [section]: !current[section] };
      try {
        localStorage.setItem(OPEN_KEY, JSON.stringify(next));
      } catch {
        // View preference only.
      }
      return next;
    });

  if (!saipen || !saipen.v1) {
    return (
      <div className={cn("flex h-full min-h-0 flex-col items-center justify-center gap-2 p-4 text-ui-xs", className)}>
        <span className="text-foreground-subtle">SAIPEN · {projectName}</span>
        {!saipenOn ? (
          <>
            <span className="text-foreground-subtlest">{fmt("zaicode.saipenSwitch.offNote")}</span>
            <button
              type="button"
              className="border border-border px-2 py-0.5 text-foreground hover:bg-hover"
              title={fmt("zaicode.saipenSwitch.turnOnHint")}
              onClick={() => void turnSaipenOn()}
            >
              {fmt("zaicode.saipenSwitch.turnOn")}
            </button>
          </>
        ) : saipen?.readError ? (
          // SRC-114: a store that is there and could not be read says so.
          <>
            <span className="text-destructive">{fmt("zaicode.saipenPane.cannotRead")}</span>
            <span className="max-w-full break-words text-center text-foreground-subtlest">{saipen.readError}</span>
            <button
              type="button"
              className="border border-border px-2 py-0.5 text-foreground hover:bg-hover"
              onClick={recheck}
            >
              {fmt("zaicode.saipenPane.retry")}
            </button>
          </>
        ) : (
          <span className="text-center text-foreground-subtlest">
            {text(
              "zaicode.saipenMenu.noStore",
              "No SAIPEN store here. The project's owner opts in with saipen init --claude.",
            )}
          </span>
        )}
      </div>
    );
  }

  const v1 = saipen.v1;
  const shares = saipenBoardShares(saipen);
  const chipColor = runtime?.color ?? null;
  const total = saipen.counts.doing + saipen.counts.todo + saipen.counts.done + saipen.counts.blocked;
  const query = technical ? findQuery.trim().toLowerCase() : "";
  const rows = zaicodeSaipenTaskRows(v1.tasks, v1.taskOrder).filter(
    (task) => !query || `${task.id} ${task.title} ${task.body}`.toLowerCase().includes(query),
  );
  const openTasks = rows.filter((task) => task.status !== "done");
  const doneTasks = rows.filter((task) => task.status === "done");
  const checkpoint = v1.checkpoint && (!v1.goal || v1.checkpoint.goal === v1.goal.id) ? v1.checkpoint : null;
  const ageOfCheckpoint = isoAge(checkpoint?.updated ?? null, now, fmt);
  const goal = v1.goal;

  const taskRow = (task: (typeof rows)[number]) => (
    <li
      key={task.id}
      className="flex min-w-0 flex-col border-b border-border/40 px-2 py-0.5"
      data-zaicode-saipen-task={task.id}
      data-zaicode-saipen-task-status={task.status}
    >
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="w-3 shrink-0 text-center" style={{ color: STATUS_COLOR[task.status] }}>
          {STATUS_GLYPH[task.status] ?? "?"}
        </span>
        <span className="w-9 shrink-0 tabular-nums text-foreground-subtle">{task.id}</span>
        {task.priority !== null ? (
          <span className="shrink-0 text-foreground-subtlest">P{task.priority}</span>
        ) : null}
        <span className="min-w-0 flex-1 break-words text-foreground" style={{ color: task.status === "done" ? "var(--color-foreground-subtlest)" : undefined }}>
          {task.title}
        </span>
      </div>
      {task.blocked ? <div className="pl-5 text-destructive">{task.blocked}</div> : null}
      {task.progress && task.status !== "done" ? <div className="pl-5 text-foreground-subtlest">{task.progress}</div> : null}
      {technical && task.waitingOn.length > 0 ? (
        <div className="pl-5 text-foreground-subtlest">
          {text("zaicode.saipenPane.waitingOn", "after {ids}", { ids: task.waitingOn.join(", ") })}
        </div>
      ) : null}
    </li>
  );

  return (
    <div className={cn("flex h-full min-h-0 flex-col bg-background text-ui-xs", className)} data-zaicode-saipen-pane>
      {/* Header: project, live pulse, checkpoint age */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
        <strong className="font-normal text-foreground">SAIPEN</strong>
        <span className="min-w-0 truncate text-foreground-subtle" title={v1.root || workspacePath}>
          {projectName}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1 text-foreground-subtlest" title={`SAIPEN ${v1.version}`}>
          <span
            className={cn("size-2 border border-black", projectWorking && "animate-pulse")}
            style={{ background: projectWorking ? "var(--color-success)" : "var(--color-foreground-subtlest)" }}
          />
          {projectWorking ? fmt("zaicode.saipenPane.liveWord") : fmt("zaicode.saipenPane.idleWord")}
          {ageOfCheckpoint ? ` · ${ageOfCheckpoint}` : ""}
        </span>
      </div>

      {/* Summary: goal state, task, next step, progress */}
      <div className="flex shrink-0 flex-col gap-1 border-b border-border px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="shrink-0 border px-1 tabular-nums"
            style={
              chipColor
                ? {
                    borderColor: chipColor,
                    color: `color-mix(in srgb, ${chipColor} 70%, var(--color-foreground))`,
                    background: `color-mix(in srgb, ${chipColor} 14%, transparent)`,
                  }
                : undefined
            }
            title={runtime ? `${runtime.verdict.label}: ${runtime.verdict.reason}` : undefined}
          >
            {headline?.phase ?? "—"}
          </span>
          <span className="shrink-0 text-foreground">{headline?.task ?? fmt("zaicode.saipenPane.noTicket")}</span>
          <span className="min-w-0 flex-1 truncate text-foreground-subtle" title={headline?.nextAction ?? undefined}>
            → {headline?.nextAction ?? "—"}
          </span>
        </div>
        {headline?.blocker ? (
          runtime?.snapshot.blockerSeen ? (
            <div className="border border-border px-1 text-foreground-subtle" title={headline.blocker}>
              {fmt("zaicode.saipenPane.blockerLine", { blocker: headline.blocker })}
            </div>
          ) : isZaicodeHumanBlocker(headline.blocker) ? (
            <div
              className="border px-1"
              style={{ borderColor: ZAICODE_WAITING_COLOR, color: ZAICODE_WAITING_COLOR }}
              title={headline.blocker}
              data-zaicode-human-wait
            >
              {fmt("zaicode.saipenPane.waitingForYou", { blocker: headline.blocker })}
            </div>
          ) : (
            <div className="border border-destructive px-1 text-destructive" title={headline.blocker}>
              {fmt("zaicode.saipenPane.blockerLine", { blocker: headline.blocker })}
            </div>
          )
        ) : null}
        <ZaicodeSaipenBlockerActions
          saipen={saipen}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
        />
        {shares ? (
          <div className="flex items-center gap-2">
            <span className="flex h-2 min-w-0 flex-1 border border-border" title={fmt("zaicode.saipenPane.sharesTitle")}>
              <span style={{ width: `${shares.done * 100}%`, background: "var(--color-success)" }} />
              <span style={{ width: `${shares.todo * 100}%`, background: "var(--color-warning)" }} />
              <span style={{ width: `${shares.human * 100}%`, background: ZAICODE_WAITING_COLOR }} />
              <span style={{ width: `${shares.blocked * 100}%`, background: "var(--color-destructive)" }} />
            </span>
            <span className="shrink-0 tabular-nums text-foreground-subtle">
              {saipen.counts.done}/{total}
            </span>
          </div>
        ) : null}
        <div className="flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-foreground-subtlest">
            {text("zaicode.saipenTasks.counts", "{active} active · {todo} todo · {blocked} blocked · {done} done", {
              active: saipen.counts.doing,
              todo: saipen.counts.todo,
              blocked: saipen.counts.blocked,
              done: saipen.counts.done,
            })}
          </span>
          <span className="flex shrink-0 gap-px" role="radiogroup" aria-label={fmt("zaicode.saipenPane.level")}>
            {ZAICODE_SAIPEN_PANEL_LEVELS.map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={level === value}
                title={fmt(`zaicode.saipenPane.level.${value}Hint`)}
                data-zaicode-saipen-level={value}
                className={cn(
                  "border px-1 leading-4",
                  level === value
                    ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                    : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
                )}
                onClick={() => updateUiPrefs({ saipenPanelLevel: value })}
              >
                {fmt(`zaicode.saipenPane.level.${value}`)}
              </button>
            ))}
          </span>
        </div>
      </div>

      {technical ? (
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
          <input
            value={findQuery}
            onChange={(event) => setFindQuery(event.target.value)}
            placeholder={fmt("zaicode.saipenPane.findPlaceholder")}
            aria-label={fmt("zaicode.saipenPane.findLabel")}
            data-zaicode-saipen-find
            className="min-w-0 flex-1 border border-border bg-background px-1 py-px text-ui-xs text-foreground placeholder:text-foreground-subtlest focus:outline-none focus-visible:border-foreground"
          />
          {findQuery ? (
            <button
              type="button"
              className="shrink-0 border border-border px-1 text-foreground-subtle hover:text-foreground"
              title={fmt("zaicode.saipenPane.clearFindTitle")}
              aria-label={fmt("zaicode.saipenPane.clearFindTitle")}
              onClick={() => setFindQuery("")}
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {operational ? (
          <>
            <SectionHeader
              open={open.goal}
              onToggle={() => toggle("goal")}
              title={<>{text("zaicode.saipenTasks.goal", "Goal")}{goal ? ` · ${goal.id}` : ""}</>}
            />
            {open.goal ? (
              <div className="flex flex-col gap-1 px-2 py-1" data-zaicode-saipen-goal>
                {goal ? (
                  <>
                    <div className="whitespace-pre-wrap break-words text-foreground">{saipenV1ObjectiveLine(goal) || goal.objective}</div>
                    <div className="text-foreground-subtlest">
                      {goal.status}
                      {goal.auto ? ` · ${text("zaicode.saipenPane.autoGoal", "continues on its own")}` : ""}
                      {goal.closed ? ` · ${goal.closed}` : ""}
                    </div>
                    {technical && goal.objective.includes("\n") ? (
                      <div className="whitespace-pre-wrap break-words text-foreground-subtle">{goal.objective}</div>
                    ) : null}
                    {goal.acceptance.length > 0 ? (
                      <>
                        <div className="text-foreground-subtle">{text("zaicode.saipenPane.acceptance", "Acceptance")}</div>
                        <Lines items={goal.acceptance} />
                      </>
                    ) : null}
                    {technical && goal.constraints.length > 0 ? (
                      <>
                        <div className="text-foreground-subtle">{text("zaicode.saipenPane.constraints", "Constraints")}</div>
                        <Lines items={goal.constraints} />
                      </>
                    ) : null}
                  </>
                ) : (
                  <div className="text-foreground-subtlest">
                    {text("zaicode.saipenTasks.noGoal", "No goal. Set one with saipen goal set.")}
                  </div>
                )}
              </div>
            ) : null}

            <SectionHeader
              open={open.checkpoint}
              onToggle={() => toggle("checkpoint")}
              title={<>{text("zaicode.saipenPane.checkpoint", "Checkpoint")}{ageOfCheckpoint ? ` · ${ageOfCheckpoint}` : ""}</>}
            />
            {open.checkpoint ? (
              <div className="flex flex-col gap-1 px-2 py-1" data-zaicode-saipen-checkpoint>
                {checkpoint ? (
                  <>
                    {checkpoint.head ? <div className="break-words text-foreground">{checkpoint.head}</div> : null}
                    <div className="break-words text-foreground-subtle">→ {checkpoint.next || "—"}</div>
                    <Lines items={technical ? checkpoint.done : checkpoint.done.slice(-5)} />
                    {technical ? <Lines items={checkpoint.notes} /> : null}
                  </>
                ) : (
                  <div className="text-foreground-subtlest">{text("zaicode.saipenPane.noCheckpoint", "No checkpoint for this goal yet.")}</div>
                )}
              </div>
            ) : null}
          </>
        ) : null}

        <SectionHeader
          open={open.tasks}
          onToggle={() => toggle("tasks")}
          title={<>{text("zaicode.saipenTasks.tasks", "Tasks")} · {openTasks.length}</>}
        />
        {open.tasks ? (
          <ul data-zaicode-saipen-task-list>
            {openTasks.length === 0 ? (
              <li className="px-2 py-1 text-foreground-subtlest">{text("zaicode.saipenTasks.none", "No tasks yet.")}</li>
            ) : (
              (operational ? openTasks : openTasks.slice(0, 3)).map(taskRow)
            )}
          </ul>
        ) : null}

        {operational ? (
          <>
            <SectionHeader
              open={open.done}
              onToggle={() => toggle("done")}
              title={<>{text("zaicode.saipenPane.done", "Done")} · {doneTasks.length}</>}
            />
            {open.done ? <ul>{(technical ? doneTasks : doneTasks.slice(0, 20)).map(taskRow)}</ul> : null}

            <SectionHeader
              open={open.inbox}
              onToggle={() => toggle("inbox")}
              title={<>{text("zaicode.saipenPane.inbox", "Inbox")} · {v1.inbox.pending.length}</>}
            />
            {open.inbox ? (
              <div className="px-2 py-1">
                <Lines items={v1.inbox.pending} empty={text("zaicode.saipenPane.inboxEmpty", "Nothing waiting.")} />
                {technical && v1.inbox.taken.length > 0 ? (
                  <div className="pt-1 text-foreground-subtlest">
                    {text("zaicode.saipenPane.inboxTaken", "{count} taken", { count: v1.inbox.taken.length })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        {technical ? (
          <>
            <SectionHeader
              open={open.memory}
              onToggle={() => toggle("memory")}
              title={<>{text("zaicode.saipenPane.memory", "Memory")} · {v1.memory.length}</>}
            />
            {open.memory ? (
              <ul className="px-2 py-1">
                {v1.memory.map((entry) => (
                  <li key={entry.id} className="flex min-w-0 items-baseline gap-1.5" title={entry.tags.join(", ")}>
                    <span className="w-14 shrink-0 text-foreground-subtlest">{entry.kind}</span>
                    <span className="min-w-0 break-words text-foreground-subtle">{entry.title}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            <SectionHeader
              open={open.evidence}
              onToggle={() => toggle("evidence")}
              title={
                <>
                  {text("zaicode.saipenPane.evidence", "Evidence")} · {v1.evidence.proof.length}
                  {v1.evidence.problems.length ? ` · ${v1.evidence.problems.length} ⚠` : ""}
                </>
              }
            />
            {open.evidence ? (
              <div className="flex flex-col gap-1 px-2 py-1">
                <Lines items={v1.evidence.proof} />
                {v1.evidence.problems.length > 0 ? (
                  <div className="text-destructive">
                    <Lines items={v1.evidence.problems} />
                  </div>
                ) : null}
                {v1.checksConfigured.length > 0 ? (
                  <div className="text-foreground-subtlest">
                    {text("zaicode.saipenPane.checks", "checks: {checks}", { checks: v1.checksConfigured.join(" · ") })}
                  </div>
                ) : null}
              </div>
            ) : null}

            <SectionHeader open={open.style} onToggle={() => toggle("style")} title={text("zaicode.saipenStyle.word", "STYLE")} />
            {open.style && v1.style ? (
              <div className="flex flex-col gap-px px-2 py-1 text-foreground-subtle">
                <div>
                  {[v1.style.implementation, v1.style.communication, v1.style.personality].filter(Boolean).join(" · ")}
                  {v1.style.maxLines ? ` · ${v1.style.maxLines}` : ""}
                  {v1.style.replyLanguage ? ` · ${v1.style.replyLanguage}` : ""}
                </div>
                <div>{v1.style.principles.join(", ")}</div>
                <div className="break-all text-foreground-subtlest">{v1.style.sources.join(" + ")}</div>
                {v1.style.warnings.length > 0 ? <div className="text-destructive">{v1.style.warnings.join("\n")}</div> : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
