/**
 * T-828: Night Hunt. One press queues a night of work: ten different stages, each a
 * complete prompt of its own, so the operator can go to sleep and open a better product
 * in the morning. `/nighthunt [stages] [focus]` is the same thing typed.
 *
 * It is not `/loop 10` with one text: the same prompt ten times makes an agent repeat
 * its first answer ten times. The stages are a route -- know the product, walk it, push
 * it into the corners, cut its power, measure it, close it, look at it, prosecute the
 * night's own work, ship it, review it -- and each starts from the log the last one left.
 *
 * Expansion and admission are `/loop`'s (SessionPane): ordinary queued prompts, in order,
 * visible and removable in the queue. Nothing here sends anything.
 */

export interface ZaicodeNightHuntStage {
  title: string;
  brief: string;
}

const ARTIFACT = "the real thing (the app, the command, the built artifact)";

export const ZAICODE_NIGHT_HUNT_STAGES: readonly ZaicodeNightHuntStage[] = [
  {
    title: "Dusk: know the product",
    brief:
      "Find out what this product promises and to whom: its documents, requirements, decisions, open issues, recent history, uncommitted changes. List each promise with the place that implements it and what really proves it today. Build it and use it once as its user would. Rank what is broken, missing or unproven by how much it hurts that user, and write the list down as tonight's route. Then start repairing from the top of it.",
  },
  {
    title: "First watch: the main road",
    brief:
      "Walk the journeys people actually take, start to finish, in the running product: first start, the main task, saving, closing, opening again. Every place where it fails, hangs, lies or leaves the user guessing is a defect. Repair them in the order a user meets them, then walk the road again.",
  },
  {
    title: "The dark corners",
    brief:
      "Go where the happy path does not: empty, huge, malformed, duplicate and foreign-language input, missing files, no network, no permission, the wrong order, the second click. Look for silent failures, wrong defaults and features that are only half there. Repair what breaks and pin each repair with a check.",
  },
  {
    title: "The power cut",
    brief:
      "Interrupt everything, on throw-away data: kill it in the middle of a write, cancel, time out, restart, run two at once, let it run long. Hunt races, partial writes, lost or corrupted state, endless retries, things that do not come back after a restart. State must survive, or recover by itself and say so.",
  },
  {
    title: "The quiet machine",
    brief:
      "Measure before touching anything: start, idle, normal use, long use; CPU, memory, disk, network, process count. Hunt leaks, orphan processes, polling, repeated scans, unbounded growth. Fix what the numbers prove and record them before and after. Idle must cost almost nothing, and no useful work may be throttled to get there.",
  },
  {
    title: "Locks and doors",
    brief:
      "Follow untrusted input and secrets through the code: injection, paths, permissions, credentials in logs, dangerous defaults, destructive actions with no way back, risky dependencies. Only inside this project and only defensively. Close what is open without taking features away.",
  },
  {
    title: "The stranger's eyes",
    brief:
      "Use the product as someone who has never seen it, then as someone who lives in it all day. Unclear words, dead controls, wasted space, clipped or overlapping layout, errors that do not say what to do, lost input, missing translations, keyboard traps. Keep the product's own look. Repair, then look at the real screen or output again.",
  },
  {
    title: "Dead of night: the prosecution",
    brief:
      'Turn against the work itself. Take every claim made tonight, and the older "done" ones that matter most, and try to prove it false. Break the code on purpose in a scratch copy: does any check notice? Does the build that was tested contain the change? Was the cause repaired, or one symptom? Where else does the same defect live? Repair everything that falls.',
  },
  {
    title: "Before dawn: ready to ship",
    brief:
      "Take the road from a clean checkout to a product in someone's hands: dependencies, build, package, install, upgrade over an older version with real settings, start, uninstall. Test the artifact, not the source tree. Make the documents say what the product does. Remove leftovers: temporary files, dead code from tonight, duplicate builds. Prepare the release; do not publish it.",
  },
  {
    title: "Dawn: the hostile release review",
    brief:
      "No new features now. Review everything changed tonight as the strictest reviewer there is: repairs that contradict each other, workarounds, half-finished edges, slower paths, forgotten processes. Run the full set of checks once on the final state and walk the main road one last time in the real product. Repair what you find, or take back a change that cannot be proven. Then write the morning report, worst news first, in the operator's language: what works now that did not, and the proof; what is still broken or unverified, in plain words; what needs the operator's decision; the exact state of source and build.",
  },
];

/** Which stages a shorter night keeps, most needed first. The route order never changes. */
const STAGE_PRIORITY = [0, 9, 1, 7, 3, 2, 8, 4, 6, 5] as const;

export const NIGHT_HUNT_MIN_STAGES = 2;
export const NIGHT_HUNT_MAX_STAGES = ZAICODE_NIGHT_HUNT_STAGES.length;
export const ZAICODE_NIGHT_HUNT_COMMAND = "/nighthunt";
/** Every queued stage starts with this; the queue and the double-press guard recognise it. */
const STAGE_PREFIX = "NIGHT HUNT ";

const CONTRACT = [
  "The operator is asleep. In the morning they open the product, not the report. Green tests are not the goal: a finished, stable product without holes is.",
  "",
  "How you work tonight:",
  "- Be endlessly useful, not endlessly busy. There is no quota and no ceiling: 70 defects found means 70 repaired, and if that uncovers 150 more, those are next. A stage is a wave of such work, not one ticket. When no justified work is left, say so and end the stage: no invented findings, no moving functions between files to look occupied, no second run of a check whose inputs did not change.",
  '- Start from the night log: what earlier stages found, changed and left open. Then check the claims you build on. An earlier "done", yours included, is a claim until you have seen it hold.',
  "- Decide routine questions yourself: take the safe option and write the decision down. Nobody answers until morning. Blocked on one thing: name the exact blocker once and take the next useful thing.",
  `- Repair causes, not symptoms. Reproduce, repair, add a check that fails without the repair, then watch ${ARTIFACT} do it right.`,
  "- Never buy green: no skipped, deleted or loosened checks, no swallowed errors, no mock where the real thing can run, no fallback that hides a failure.",
  "- Say what you know and how you know it: SEEN RUNNING, PROVEN BY A TEST, NOT VERIFIED (why), BLOCKED (by what).",
  "- Protect what is not yours: uncommitted work, user data, settings, secrets. No publishing, deploying, force-push, history rewrite or hard reset, and no deletion outside your own temporary files. Stop only the processes you started, and stop all of them.",
  "- The project's own rules come first (AGENTS.md, CLAUDE.md, README, SAIPEN where the project uses it).",
].join("\n");

const CLOSING =
  "End the stage with the product working and the night log up to date: found, repaired, proof, still open, first thing for the next stage. Keep the log where this project keeps such notes; if it has no such place, in NIGHT_HUNT.md at the project root, uncommitted.";

function stagesFor(count: number): readonly ZaicodeNightHuntStage[] {
  const kept = new Set<number>(STAGE_PRIORITY.slice(0, count));
  return ZAICODE_NIGHT_HUNT_STAGES.filter((_, index) => kept.has(index));
}

export interface ZaicodeNightHuntRequest {
  count: number;
  /** The operator's own words on what matters most tonight; empty = the whole product. */
  focus: string;
}

/**
 * `/nighthunt`, `/nighthunt 5`, `/nighthunt the installer`, `/nighthunt 5 the installer`.
 * A count outside the route is brought to the nearest one: there is nothing to refuse.
 */
export function parseZaicodeNightHunt(args: string): ZaicodeNightHuntRequest {
  const trimmed = args.trim();
  const match = /^(\d{1,4})(?:\s+([\s\S]*))?$/.exec(trimmed);
  const asked = match ? Number.parseInt(match[1]!, 10) : NIGHT_HUNT_MAX_STAGES;
  return {
    count: Math.min(NIGHT_HUNT_MAX_STAGES, Math.max(NIGHT_HUNT_MIN_STAGES, asked)),
    focus: (match ? (match[2] ?? "") : trimmed).trim(),
  };
}

/** The prompts of one night, in order. */
export function zaicodeNightHuntTexts({ count, focus }: ZaicodeNightHuntRequest): string[] {
  const stages = stagesFor(count);
  return stages.map((stage, index) =>
    [
      `${STAGE_PREFIX}${index + 1}/${stages.length} — ${stage.title}`,
      "",
      `This stage: ${stage.brief}`,
      ...(focus ? ["", `The operator asked to look hardest at: ${focus}`] : []),
      "",
      CONTRACT,
      "",
      CLOSING,
    ].join("\n"),
  );
}

/** Is a night already waiting in this queue? A second press must not stack another one on it. */
export function hasZaicodeNightHunt(texts: readonly string[]): boolean {
  return texts.some((text) => text.startsWith(STAGE_PREFIX));
}
