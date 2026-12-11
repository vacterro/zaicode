/**
 * Director prompt composer (T-596 / SRC-439 R004).
 *
 * The safety and evidence contract is immutable: a custom policy can change
 * rigor and workflow but can never replace host authority, budget, or Stop.
 * Composition is pure and deterministic so the same inputs always yield the
 * same fingerprint, which is what binds a verdict to the policy it ran under.
 */

import { createHash } from "node:crypto";
import {
  ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION,
  ZAICODE_DIRECTOR_DEFAULT_POLICY_TEXT,
  ZAICODE_DIRECTOR_SAFETY_CONTRACT,
  type ZaicodeDirectorPolicyBinding,
  type ZaicodeDirectorPolicySelect,
} from "@zcode/shared";

/** Never editable by the operator. Prepended to every composed prompt. */
export const DIRECTOR_SAFETY_CONTRACT = ZAICODE_DIRECTOR_SAFETY_CONTRACT;

/** Versioned built-in policy used when the operator leaves the field empty. */
export const DEFAULT_DIRECTOR_POLICY: ZaicodeDirectorPolicySelect = {
  kind: "default",
  version: ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION,
};

export interface ComposeDirectorPromptInput {
  policy: ZaicodeDirectorPolicySelect;
  acceptanceCriteria: string[];
  currentVerifiedState: string;
  evidencePackages: string[];
  composedAt: string;
}

export interface ComposedDirectorPrompt {
  text: string;
  binding: ZaicodeDirectorPolicyBinding;
}

function policyBody(policy: ZaicodeDirectorPolicySelect): string {
  if (policy.kind === "custom" && policy.text.trim()) {
    return `USER DIRECTOR INSTRUCTIONS (custom policy, version ${policy.version})\n${policy.text.trim()}`;
  }
  return `DEFAULT DIRECTOR POLICY (version ${policy.version})\n${DEFAULT_POLICY_BODY}`;
}

const DEFAULT_POLICY_BODY = ZAICODE_DIRECTOR_DEFAULT_POLICY_TEXT;

/**
 * Compose the five-part prompt and fingerprint it. Order is fixed and the
 * safety contract is always first, so a custom policy cannot demote it.
 */
export function composeDirectorPrompt(input: ComposeDirectorPromptInput): ComposedDirectorPrompt {
  const sections = [
    DIRECTOR_SAFETY_CONTRACT,
    policyBody(input.policy),
    `PROJECT ACCEPTANCE CRITERIA\n${input.acceptanceCriteria.join("\n")}`,
    `CURRENT VERIFIED STATE\n${input.currentVerifiedState}`,
    `EVIDENCE PACKAGE\n${input.evidencePackages.join("\n")}`,
  ];
  const text = sections.join("\n\n");
  const fingerprint = createHash("sha256").update(text, "utf8").digest("hex");
  return {
    text,
    binding: {
      version: input.policy.version,
      fingerprint,
      composedAt: input.composedAt,
    },
  };
}

/**
 * A mid-run edit applies only to the next safe cycle. Callers keep the
 * original binding for an in-flight run; this guard makes that explicit by
 * reporting whether a new composition would change the fingerprint.
 */
export function directorPolicyChanged(
  inFlight: ZaicodeDirectorPolicyBinding,
  candidate: ZaicodeDirectorPolicyBinding,
): boolean {
  return inFlight.fingerprint !== candidate.fingerprint;
}
