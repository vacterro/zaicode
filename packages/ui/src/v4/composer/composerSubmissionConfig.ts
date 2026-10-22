import { resolveExecutionState, type ModelSelection } from "@zcode/shared";
import { submissionModeSchema, type SubmissionMode } from "@zcode/shared/zcode-protocol-v4";
import type { ModelSelectionView } from "@zcode/services";
import { validateModelSelectionOptions } from "@zcode/provider";
import type { ComposerSendReadiness } from "@/shortcuts/composerShortcuts.js";

export interface ComposerSubmissionConfig {
  modelSelection: ModelSelection;
  mode: SubmissionMode;
  planEnabled: boolean;
}

/** The model list read state, narrowed to what the admission gate needs. */
export type ComposerModelListStatus = "loading" | "ready" | "unavailable" | "error";

/**
 * T-412: why a submission cannot be built, in the order the operator can act on.
 *
 * `createComposerSubmissionConfig` answers one bit ("can I build a Submission?");
 * a boolean cannot say WHICH of the model-shaped reasons blocked it, and the
 * composer answered every one of them with "The current message cannot be
 * submitted yet." Each kind below names its own next step.
 */
export type ComposerSubmissionBlock =
  | { kind: "ready" }
  | { kind: "no_composer" }
  | { kind: "session_not_live" }
  | { kind: "model_list_loading" }
  | { kind: "model_list_unavailable" }
  | { kind: "model_list_error" }
  | { kind: "no_model_selected" }
  | { kind: "model_not_available" }
  | { kind: "model_options_unsupported" }
  | { kind: "invalid_mode" };

/**
 * The blocks a mechanical continuation command is allowed to ignore.
 *
 * The host admits a recognized continuation without a model (it is a command,
 * not a prompt), so the model-shaped blocks must not refuse it. The session
 * block and the mode block still apply: a command needs a live session and a
 * valid permission mode like any other input.
 */
export function isModelGatedSubmissionBlock(block: ComposerSubmissionBlock): boolean {
  return (
    block.kind === "model_list_loading" ||
    block.kind === "model_list_unavailable" ||
    block.kind === "model_list_error" ||
    block.kind === "no_model_selected" ||
    block.kind === "model_not_available" ||
    block.kind === "model_options_unsupported"
  );
}

/** The composer readiness a block produces; the blocker text lives in one table. */
export function composerSubmissionBlockReadiness(block: ComposerSubmissionBlock): ComposerSendReadiness {
  switch (block.kind) {
    case "ready":
      return "ready";
    case "session_not_live":
      return "session_not_live";
    case "model_list_loading":
      return "model_list_loading";
    case "model_list_unavailable":
      return "model_list_unavailable";
    case "model_list_error":
      return "model_list_error";
    case "no_model_selected":
      return "no_model_selected";
    case "model_not_available":
      return "model_not_available";
    case "model_options_unsupported":
      return "model_options_unsupported";
    default:
      return "not_submittable";
  }
}

/**
 * 在点击提交的瞬间，把 Composer 意图冻结成本次 Submission 的执行配置。
 */
export function createComposerSubmissionConfig(
  composer:
    | { mode?: string; planEnabled?: boolean; modelSelection?: ModelSelection }
    | null
    | undefined,
  view: ModelSelectionView | null,
): ComposerSubmissionConfig | null {
  // 只读子会话和未挂载 Composer 的 SessionPane 不提供草稿；这类场景没有可提交配置，
  // 不能因为渲染提交门禁而读取 undefined 并让整个会话区域崩溃。
  if (!composer) {
    return null;
  }
  const selection = composer.modelSelection;
  const mode = submissionModeSchema.safeParse(composer.mode);
  const model =
    selection &&
    view?.providers
      .find((provider) => provider.providerId === selection.providerId)
      ?.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!mode.success || !selection || !model || !validateModelSelectionOptions(model, selection).ok)
    return null;
  // 不读取 Session 或显示别名；复制所有选择叶子，防止 await 后用户切模改变本次请求。
  return Object.freeze({
    mode: mode.data === "plan" ? "build" : mode.data,
    planEnabled: resolveExecutionState(composer).planEnabled,
    modelSelection: Object.freeze({
      providerId: selection.providerId,
      modelId: selection.modelId,
      options: Object.freeze({ reasoningLevel: selection.options!.reasoningLevel! }),
    }),
  });
}

/**
 * The same admission decision as `createComposerSubmissionConfig`, but with the
 * reason kept. The model list status is read first: while the host list is
 * still loading, the selection cannot be judged yet, and "still loading" is
 * the truth the operator needs.
 */
export function resolveComposerSubmissionBlock(
  composer:
    | { mode?: string; planEnabled?: boolean; modelSelection?: ModelSelection }
    | null
    | undefined,
  view: ModelSelectionView | null,
  modelListStatus: ComposerModelListStatus,
): ComposerSubmissionBlock {
  if (!composer) return { kind: "no_composer" };
  if (modelListStatus === "loading") return { kind: "model_list_loading" };
  if (modelListStatus === "unavailable") return { kind: "model_list_unavailable" };
  if (modelListStatus === "error") return { kind: "model_list_error" };
  const selection = composer.modelSelection;
  if (!selection) return { kind: "no_model_selected" };
  const mode = submissionModeSchema.safeParse(composer.mode);
  if (!mode.success) return { kind: "invalid_mode" };
  const model =
    view?.providers
      .find((provider) => provider.providerId === selection.providerId)
      ?.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!model) return { kind: "model_not_available" };
  if (!validateModelSelectionOptions(model, selection).ok)
    return { kind: "model_options_unsupported" };
  return { kind: "ready" };
}
