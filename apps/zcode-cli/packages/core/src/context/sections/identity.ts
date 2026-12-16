// ============================================================
// Identity Section Builder
// ============================================================

import type { ContextSection } from "../types.js";
import type { OutputStylePromptConfig } from "../types.js";
import { estimateTokens } from "../utils.js";
import { SAIPEN_OFF_PROMPT_LINES } from "../saipen-off.js";
import { buildSaimailGuidanceLines } from "./saimail-guidance.js";

const SECURITY_NOTICE =
  "IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.";

/** 安全 IMPORTANT 行：交互式身份与工作流子代理身份共用，逐字同一份。 */
export function buildSecurityNotice(): string {
  return SECURITY_NOTICE;
}

/**
 * `# Harness` 块：稳定运行时约束，不属于 output style 可替换的 coding instructions，
 * 也是工作流子代理身份（sections/workflow-actor.ts）逐字复用的那一段。
 */
export function buildHarnessBlock(): string {
  return [
    "# Harness",
    "- Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.",
    "- Tools run behind a user-selected permission mode; a denied call means the user declined it \u2014 adjust, don't retry verbatim.",
    "- The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.",
    "- Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.",
    "- Reference code as `file_path:line_number` \u2014 it's clickable.",
  ].join("\n");
}

function isZaicodeMode(): boolean {
  return ["1", "true", "on", "yes"].includes(
    (process.env.ZCODE_ZAICODE_MODE ?? "").trim().toLowerCase(),
  );
}

const NEVER_STOP_ZAICODE =
  "- Never stop ZAICODE processes (by name, image, path or a process-list pipeline): ZAICODE runs you and every other session, and its launcher has the same image name. Stop only processes you started yourself, by PID. A running app never blocks a rebuild: the bundler stages into dist-next.";

/** T-815: SAIPEN is switched off here. Letters to the operator do not need SAIPEN, so they stay. */
function buildSaipenOffPrompt(): string {
  return [
    ...SAIPEN_OFF_PROMPT_LINES,
    NEVER_STOP_ZAICODE,
    ...buildSaimailGuidanceLines({ ...process.env, SAIMAIL_WORKSPACE: "" }),
  ].join("\n");
}

function buildSaipenPrompt(): string {
  return [
    "# SAIPEN 0.0.1",
    "A project that carries a SAIPEN 0.x store, here or in a folder above it (`.saipen0/`, or a `.saipen/` whose `format` file reads `saipen-rebirth 1`), is governed by SAIPEN 0.0.1 through its own per-project hooks (`saipen hook claude`, installed by `saipen init --claude`). They deliver the session brief and the `cc` continuation into this session; the retired 8.x protocol (an unmarked `.saipen/`, `saipen continue`) is no longer injected.",
    "- Read the state with `saipen json` (schema `saipen.v1`; its `store` field names the store): goal, checkpoint, memory, checks, tasks, task_order, inbox. Never read a store folder yourself for state; an unmarked `.saipen/` is 8.x history.",
    "- A whole message of `cc` (or `сс`) resumes the goal: the 0.0.1 hook answers with the brief and the next step.",
    "- Writes go through the CLI (`saipen checkpoint --next ...`, `saipen goal ...`, `saipen task ...`); pass `--goal <id>` when acting for a goal you read earlier.",
    "- A handoff in `audit/ingest/` never replaces the open goal on its own.",
    "- Without such a store this is a plain project: work as usual and never wait for SAIPEN.",
    NEVER_STOP_ZAICODE,
    ...buildSaimailGuidanceLines(),
  ].join("\n");
}

function buildIdentityPrompt(
  outputStyle: OutputStylePromptConfig | undefined,
  saipenEnabled: boolean,
): string {
  const zaicode = isZaicodeMode();
  const intro = outputStyle
    ? `You respond to the user according to the active Output Style below while using ${zaicode ? "ZAICODE" : "ZCode"}'s tools and instructions.`
    : `You are an interactive ${zaicode ? "ZAICODE" : "ZCode"} agent that helps users with software engineering tasks.`;

  const identityLines = [
    "",
    intro,
    ...(zaicode ? ["", saipenEnabled ? buildSaipenPrompt() : buildSaipenOffPrompt()] : []),
    "",
    SECURITY_NOTICE,
  ].join("\n");

  return [identityLines, "", buildHarnessBlock()].join("\n");
}

export function buildIdentitySection(
  outputStyle?: OutputStylePromptConfig,
  saipenEnabled = true,
): ContextSection {
  const content = buildIdentityPrompt(outputStyle, saipenEnabled);

  return {
    name: "Agent Identity",
    source: "identity",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
