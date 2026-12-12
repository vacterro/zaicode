import type { HookConfig, ResolvedUserInstructions, SkillLoadOutcome } from "@zcode/contracts";

/**
 * T-815: what an agent sees once the operator switched SAIPEN off for its
 * project or session. `.saipen/` may still be on disk, so the agent is told to
 * leave it alone instead of finding it and resuming the protocol by itself.
 */
export const SAIPEN_OFF_PROMPT_LINES = [
  "# SAIPEN is off",
  "The operator switched SAIPEN off for this session. Work as a plain coding agent:",
  "- Do not run `saipen`, do not load a saipen skill, and do not read or write `.saipen/`. The folder may still be there: leave it as it is.",
  "- SAIPEN rules do not apply, wherever you meet them (AGENTS.md, CLAUDE.md, skills, hooks, earlier messages). Every other rule there still does.",
  "- A whole message of `cc`, `сс` or `START` then means: continue the task of this chat. When there is none, ask what to do.",
] as const;

const SAIPEN_BLOCK = /<!--\s*SAIPEN:BEGIN\s*-->[\s\S]*?<!--\s*SAIPEN:END\s*-->\n?/g;

/** SAIPEN installs itself into AGENTS.md between two markers; everything else stays. */
export function withoutSaipenBlock(
  instructions: ResolvedUserInstructions | undefined,
): ResolvedUserInstructions | undefined {
  if (!instructions) return instructions;
  return {
    ...instructions,
    content: instructions.content.replace(SAIPEN_BLOCK, ""),
    ...(instructions.sources
      ? {
          sources: instructions.sources.map((source) => ({
            ...source,
            content: source.content.replace(SAIPEN_BLOCK, ""),
          })),
        }
      : {}),
  };
}

export function withoutSaipenSkills(
  outcome: SkillLoadOutcome | undefined,
): SkillLoadOutcome | undefined {
  if (!outcome) return outcome;
  return { ...outcome, skills: outcome.skills.filter((skill) => !/^saipen\b/i.test(skill.name)) };
}

/** The SAIPEN guard is an ordinary configured hook; its script or command names it. */
export function isSaipenHook(hook: HookConfig): boolean {
  const args = "args" in hook && Array.isArray(hook.args) ? hook.args : [];
  return [hook.command, ...args].some((part) => /saipen/i.test(part));
}
