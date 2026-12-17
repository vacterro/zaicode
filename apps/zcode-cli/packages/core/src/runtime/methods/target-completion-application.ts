import {
  ZAICODE_QUALITY_ESCALATION_HINTS,
  planZaicodeQualityEscalation,
  type ZaicodeQualityObligation,
} from "@zcode/shared";
import {
  GoalCompletionDisposition,
  SessionEventType,
  goalCompletionDispositionOf,
  isGoalCompletionBlockedDisposition,
  isGoalCompletionComplete,
  traceContextToLogContext,
} from "../deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveAndValidateQualityEvidence } from "./completion-quality-evidence.js";
import { stopStalledGoal } from "./goal-stall.js";
import {
  fenceReviewSettlement,
  resolveIndependentChallenger,
  type IndependentChallengerReceipt,
} from "./independent-challenger.js";

/**
 * SAIHANDOFF F-01 (Q1): applying a completion verdict to the active goal.
 *
 * The drift was one line: the completion path read `passed` as "the objective is
 * complete", so a board whose only remainder was blocked on a human closed the
 * goal. The decision is one owner now -- complete the goal ONLY on a COMPLETE
 * disposition, park it on a blocked one, and otherwise leave it open -- with one
 * reader and one place to test, instead of a boolean interpreted at three
 * call sites.
 */
export interface GoalCompletionApplication {
  target: SessionGoal;
  verification: GoalCompletionVerificationOutput;
}

/** Apply a verifier verdict to the active goal; the verdict itself is never rewritten. */
export async function applyGoalCompletionVerdict(
  this: AgentRuntimeInternal,
  input: {
    target: SessionGoal;
    traceContext: TraceContext;
    verification: GoalCompletionVerificationOutput;
    challengerReceipt?: IndependentChallengerReceipt | null;
  },
): Promise<GoalCompletionApplication> {
  const { target, traceContext, verification } = input;
  const unchanged: GoalCompletionApplication = { target, verification };
  const store = this.sessionStore;
  if (!store) return unchanged;

  if (!isGoalCompletionComplete(verification)) {
    // T-825: a verdict that would start another turn is checked for progress first.
    // T33: so is a check that could not decide (it failed, timed out or could not
    // read SAIPEN): such a verdict now continues the goal instead of silently
    // ending it, and the goal's own continuation ceiling still applies.
    const decided = goalVerdictContinues(verification)
      ? ((await continuationLimitVerdict.call(this, target, verification)) ??
        (await stopStalledGoal(this, target, verification)))
      : verification;
    if (decided !== verification) {
      await persistQualityDemotionEvent.call(this, { target, traceContext, verification: decided });
    }
    if (isGoalCompletionBlockedDisposition(goalCompletionDispositionOf(decided))) {
      await parkBlockedActiveGoal.call(this, { reason: decided.reason, target, traceContext });
    }
    return { target, verification: decided };
  }

  // T-650 / SAIHANDOFF MODE 2 §7-§8, §11, §14: resolve claimed obligations
  // against trusted Host/runtime evidence, count consecutive unresolved
  // demotions (resetting on meaningful progress), persist the effective
  // demotion durably, dispatch real strategy actions, and stop cleanly on
  // exhaustion instead of repeating forever.
  // T-659: the policy must see the ACTUAL objective, not only the session id.
  // The bootstrap resolver reads the live durable snapshot, so a policy change
  // made while the goal is running applies on the next verdict.
  const policy =
    this.config?.resolveQualityPolicyForObjective?.(target.objective) ??
    this.config?.qualityPolicy;
  if (policy) {
    let challengerReceipt = input.challengerReceipt ?? null;
    let validation = await resolveAndValidateQualityEvidence({
      runtime: this,
      target,
      policy,
      verification,
      challengerReceipt,
    });

    if (!validation.complete) {
      const consecutiveDemotions = await countConsecutiveQualityDemotions.call(this, {
        targetId: target.targetID,
        currentSourceFingerprint: validation.sourceFingerprint,
        currentMissingCount: validation.missing.length,
      });
      const escalationPlan = planZaicodeQualityEscalation({
        consecutiveDemotions: consecutiveDemotions + 1,
      });

      // Q18: when independent_review strategy is selected, dispatch the
      // configured Reviewer or the runtime's own production subagent reviewer.
      // T-813: the operator's REV OFF for this project dispatches no reviewer.
      const challenger =
        policy.independentReview === false ? undefined : resolveIndependentChallenger(this);
      if (escalationPlan.step === "independent_review" && !challengerReceipt && challenger) {
        try {
          challengerReceipt = await challenger.runIndependentChallenge({
            sessionId: String(this.sessionId),
            executorId: this.config.executorIdentity ?? String(this.sessionId),
            targetId: target.targetID,
            objective: target.objective,
            workspaceRoot: this.workspaceRoot || this.workingDirectory || "",
            sourceFingerprint: validation.sourceFingerprint,
            mode: "challenge",
          });
          // A08: the escalation review settled after the certified generation and
          // may not certify bytes it never observed.
          const fence = await fenceReviewSettlement({
            runtime: this,
            workspaceRoot: this.workspaceRoot || this.workingDirectory || "",
            certifiedFingerprint: validation.sourceFingerprint,
          });
          if (!fence.ok) {
            this.logger?.warn("independent challenger verdict discarded after settlement fence", {
              event: "goal_completion.independent_challenger_stale",
              module: "core.runtime",
              sessionId: this.sessionId,
              targetID: target.targetID,
              fenceCode: fence.code,
              fenceReason: fence.reason,
            });
            challengerReceipt = null;
          }
          validation = await resolveAndValidateQualityEvidence({
            runtime: this,
            target,
            policy,
            verification,
            challengerReceipt,
          });
        } catch (error) {
          this.logger?.warn("independent challenger dispatch failed during escalation", {
            event: "goal_completion.independent_challenger_failed",
            module: "core.runtime",
            sessionId: this.sessionId,
            targetID: target.targetID,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (!validation.complete) {
        const missing = validation.missing.join(", ");
        const rejectionSummary = validation.rejections
          .map((item) => `${item.id}(${item.code})`)
          .join(", ");
        const decompositionHint =
          escalationPlan.step === "decompose"
            ? ` Verifiable sub-units: ${validation.missing.map((id, i) => `${i + 1}) resolve ${id}`).join("; ")}.`
            : "";
        const challengerHint = challengerReceipt
          ? ` Independent challenger (${challengerReceipt.reviewerId}): ${challengerReceipt.disposition} (${challengerReceipt.summary}).`
          : "";
        const demotedVerification: GoalCompletionVerificationOutput = {
          ...verification,
          passed: false,
          disposition: escalationPlan.exhausted
            ? GoalCompletionDisposition.BlockedExternal
            : GoalCompletionDisposition.Continue,
          reason: escalationPlan.exhausted
            ? `${verification.reason} [quality gate ${policy.level} v${policy.policyVersion}: strategy ladder exhausted after ${escalationPlan.consecutiveDemotions} consecutive refusals; unresolved ${rejectionSummary}]`
            : `${verification.reason} [quality gate ${policy.level} v${policy.policyVersion}: missing ${missing}; rejected ${rejectionSummary}]`,
          nextAction: escalationPlan.exhausted
            ? `Quality strategy ladder exhausted; preserve current work and unresolved obligations (${missing}) for operator decision.`
            : `Evidence the missing quality obligations before claiming completion: ${missing}.` +
              ` Strategy escalation (${escalationPlan.step}): ${ZAICODE_QUALITY_ESCALATION_HINTS[escalationPlan.step]}.` +
              decompositionHint +
              challengerHint,
          quality: {
            level: policy.level,
            obligations: verification.quality?.obligations ?? [],
            ...(validation.sourceFingerprint ? { sourceFingerprint: validation.sourceFingerprint } : {}),
            escalationStep: escalationPlan.step,
            ...(escalationPlan.exhausted ? { strategyExhausted: true } : {}),
            missingObligations: [...validation.missing] as ZaicodeQualityObligation[],
            protocolDisposition: goalCompletionDispositionOf(verification),
            reviewDisposition: escalationPlan.exhausted
              ? GoalCompletionDisposition.BlockedExternal
              : GoalCompletionDisposition.Continue,
          },
        };

        await persistQualityDemotionEvent.call(this, {
          target,
          traceContext,
          verification: demotedVerification,
        });

        this.logger?.warn("goal completion refused by the quality policy", {
          event: "goal_completion.quality_refused",
          module: "core.runtime",
          sessionId: this.sessionId,
          targetID: target.targetID,
          level: policy.level,
          policyVersion: policy.policyVersion,
          policySource: policy.source,
          missing: validation.missing,
          rejections: validation.rejections,
          escalation: escalationPlan.step,
          exhausted: escalationPlan.exhausted,
        });

        if (escalationPlan.exhausted) {
          await parkBlockedActiveGoal.call(this, {
            reason: demotedVerification.reason,
            target,
            traceContext,
          });
        }
        return {
          target,
          verification: demotedVerification,
        };
      }
    }
  }

  // §15: Re-read active target and pass authoritative CAS expectations so a
  // late verdict for stopped or replaced Goal A can NEVER complete Goal B.
  const previousTarget = await this.readSessionTargetForContext(traceContext);
  if (
    !previousTarget ||
    previousTarget.status !== "active" ||
    previousTarget.targetID !== target.targetID
  ) {
    this.logger?.warn("stale completion verdict ignored because active target changed", {
      event: "goal_completion.stale_verdict_fenced",
      module: "core.runtime",
      sessionId: this.sessionId,
      verifiedTargetID: target.targetID,
      currentTargetID: previousTarget?.targetID ?? null,
      currentStatus: previousTarget?.status ?? null,
    });
    return unchanged;
  }
  const completedTarget = await store.updateTargetStatus({
    sessionID: this.sessionId,
    status: "complete",
    expectedTargetID: target.targetID,
    expectedTargetStatus: "active",
    expectedTargetUpdatedAt: previousTarget.time.updated,
  });
  if (
    !completedTarget ||
    completedTarget.targetID !== target.targetID ||
    completedTarget.status !== "complete"
  ) {
    return unchanged;
  }
  await this.recordTargetChanged({
    action: "status_updated",
    previousTarget,
    source: "runtime",
    target: completedTarget,
    traceContext,
  });

  return {
    target: completedTarget,
    verification,
  };
}

/**
 * T33: the most automatic continuations one goal may run. It is a ceiling for a
 * goal that keeps proving progress (the stall guard ends one that does not), and
 * reaching it parks the goal -- it stays open and resumes on request.
 */
export const GOAL_AUTOMATIC_CONTINUATION_LIMIT = 10_000;

/**
 * T33: whether the goal goes on after this verdict. A next action does, and so
 * does a check that could not decide: a verifier that failed, timed out or could
 * not read SAIPEN is no reason to stop a goal. Only completion and a blocked
 * verdict end the automatic continuation.
 */
export function goalVerdictContinues(verification: GoalCompletionVerificationOutput): boolean {
  if (isGoalCompletionComplete(verification)) return false;
  return !isGoalCompletionBlockedDisposition(goalCompletionDispositionOf(verification));
}

/** T33: the parked verdict once the goal has used its continuation ceiling; null before. */
async function continuationLimitVerdict(
  this: AgentRuntimeInternal,
  target: SessionGoal,
  verification: GoalCompletionVerificationOutput,
): Promise<GoalCompletionVerificationOutput | null> {
  let iteration = 0;
  try {
    const projection = await this.rebuildProjection();
    iteration = projection.targetCompletionVerificationTimeline
      .filter((item) => item.targetId === target.targetID)
      .reduce((latest, item, index) => Math.max(latest, item.goalIteration ?? index + 1), 0);
  } catch {
    return null;
  }
  if (iteration < GOAL_AUTOMATIC_CONTINUATION_LIMIT) return null;
  const { nextAction: _unused, ...rest } = verification;
  return {
    ...rest,
    passed: false,
    disposition: GoalCompletionDisposition.BlockedHuman,
    reason: `${verification.reason} [automatic continuation stopped: this goal reached its limit of ${GOAL_AUTOMATIC_CONTINUATION_LIMIT} automatic continuations. The goal stays open; resume it to continue.]`,
  };
}

async function countConsecutiveQualityDemotions(
  this: AgentRuntimeInternal,
  input: { targetId: string; currentSourceFingerprint?: string; currentMissingCount: number },
): Promise<number> {
  try {
    const projection = await this.rebuildProjection();
    const timeline = projection.targetCompletionVerificationTimeline.filter(
      (item) => item.targetId === input.targetId,
    );
    let consecutive = 0;
    let lastMissingCount = input.currentMissingCount;
    for (let idx = timeline.length - 1; idx >= 0; idx -= 1) {
      const verification = timeline[idx]?.verification;
      if (!verification) continue;
      const isQualityDemotion =
        verification.disposition === "continue" && /\bquality gate\b/.test(verification.reason ?? "");
      // An intervening non-demotion event is not progress and must not hide the
      // streak (T-659 §11). Only a measured improvement in the unresolved set
      // resets it; a changed source fingerprint alone proves different bytes,
      // not better quality.
      if (!isQualityDemotion) continue;
      const prevMissing = verification.quality?.missingObligations?.length;
      if (typeof prevMissing === "number" && lastMissingCount < prevMissing) {
        // Strictly fewer unresolved obligations is measurable progress.
        break;
      }
      if (typeof prevMissing === "number") lastMissingCount = prevMissing;
      consecutive += 1;
    }
    return consecutive;
  } catch {
    return 0;
  }
}

async function persistQualityDemotionEvent(
  this: AgentRuntimeInternal,
  input: {
    target: SessionGoal;
    traceContext: TraceContext;
    verification: GoalCompletionVerificationOutput;
  },
): Promise<void> {
  if (typeof this.appendEvent !== "function" || typeof this.createEvent !== "function") return;
  try {
    await this.appendEvent(
      this.createEvent(
        SessionEventType.TargetCompletionVerification,
        {
          status: "completed",
          targetId: input.target.targetID,
          verification: input.verification,
          verificationId: `quality-gate:${input.target.targetID}:${Date.now()}`,
        },
        input.traceContext,
      ),
      input.traceContext,
    );
  } catch {
    // Best-effort durable recording; refusal itself still takes effect.
  }
}

/**
 * Park an active goal whose verdict is blocked on a human or an external
 * resource. Paused is this product's resumable, non-terminal goal state: it stops
 * autonomous continuation, it is never reported complete, and the operator's
 * explicit resumeGoal (/goal resume) takes the goal up again once the dependency
 * is gone. Best-effort by design -- the verdict is already truthful and already
 * published, so a failed status write is logged, never promoted to a failed turn.
 */
async function parkBlockedActiveGoal(
  this: AgentRuntimeInternal,
  input: { reason: string; target: SessionGoal; traceContext: TraceContext },
): Promise<void> {
  const store = this.sessionStore;
  if (!store) return;
  try {
    // Re-read before mutating: the verifier request is asynchronous, and the
    // operator may have stopped or replaced the goal while it was in flight.
    const latest = await this.readSessionTargetForContext(input.traceContext);
    if (!latest || latest.status !== "active" || latest.targetID !== input.target.targetID) return;
    const pausedTarget = await store.updateTargetStatus({
      sessionID: this.sessionId,
      status: "paused",
      // T-478: the runtime parked it on a blocked verdict. This is a system
      // condition, not the operator's decision, and the persisted origin is what
      // lets the UI stop reporting this park as an operator Stop.
      pauseOrigin: "system",
      // T-659 §10: the same generation fence the completion branch uses. A
      // re-read followed by an unguarded write is not a compare-and-set; a late
      // blocked verdict for Goal A must never pause a replacement Goal B.
      expectedTargetID: input.target.targetID,
      expectedTargetStatus: "active",
      expectedTargetUpdatedAt: latest.time.updated,
    });
    if (!pausedTarget) return;
    await this.recordTargetChanged({
      action: "status_updated",
      previousTarget: latest,
      source: "runtime",
      target: pausedTarget,
      traceContext: input.traceContext,
    });
  } catch (error) {
    this.logger?.warn("Goal park after a blocked verdict failed", {
      ...traceContextToLogContext(input.traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "target.completion_verification.blocked_park_failed",
      module: "core.runtime",
      reason: input.reason,
      status: "failed",
      targetId: input.target.targetID,
    });
  }
}
