import type { AiSdkModelAdapter } from "@zcode/adapters/model";
import type { Model } from "@zcode/contracts";
import type { AgentRuntimeDeps } from "@zcode/core";
import {
  type ModelSelection,
  type ModelSelectionValidation,
  type Provider,
  type ProviderModel,
  type ProviderRegistryView,
} from "@zcode/provider";
import {
  completeAuxiliaryRegistryModelSelection,
  createRegistrySelectionProtocolError,
} from "./provider-registry-selection.js";

export type RuntimeModelFactory = NonNullable<AgentRuntimeDeps["modelFactory"]>;

export interface ProviderRegistryModelSource {
  getView(): ProviderRegistryView;
  getProvider(providerId: string): Provider | undefined;
  getModel(providerId: string, modelId: string): ProviderModel | undefined;
  validateSelection(selection: ModelSelection): ModelSelectionValidation;
  onDidChange(listener: () => void): () => void;
}

type ApiProviderModelAdapter = Pick<AiSdkModelAdapter, "createModel">;

interface ApiProviderModelRuntimeOptions {
  readonly registry: ProviderRegistryModelSource;
  readonly modelAdapter: ApiProviderModelAdapter;
  /**
   * The configured default route. Used ONLY when the requested selection names a
   * provider this registry does not own (a provider removed or renamed while a
   * session still remembers it). A missing model on an owned provider still
   * fails: that is a real misconfiguration the operator must see.
   */
  readonly fallbackSelection?: ModelSelection;
  /** Observability hook for a substitution; never used to mint authority. */
  readonly onSubstitute?: (requested: ModelSelection, used: ModelSelection) => void;
}

/**
 * 从业务 Registry 精确查找一次完整事实，并直接创建冻结静态配置的 Model。
 */
export class ApiProviderModelRuntime {
  readonly #registry: ProviderRegistryModelSource;
  readonly #modelAdapter: ApiProviderModelAdapter;
  readonly #fallbackSelection?: ModelSelection;
  readonly #onSubstitute?: (requested: ModelSelection, used: ModelSelection) => void;
  #started = false;

  constructor(options: ApiProviderModelRuntimeOptions) {
    this.#registry = options.registry;
    this.#modelAdapter = options.modelAdapter;
    this.#fallbackSelection = options.fallbackSelection;
    this.#onSubstitute = options.onSubstitute;
  }

  readonly modelFactory: RuntimeModelFactory = (target): Model => {
    if (!this.#started) throw new Error("ApiProviderModelRuntime 必须先 start() 再创建 Model");
    const selection = this.#admitSelection(target.selection);
    const providerId = selection.providerId;
    const modelId = selection.modelId;
    const provider = this.#registry.getProvider(providerId);
    if (!provider) throw new Error("Registry Selection 校验与 Provider 索引结果不一致");
    const registryModel = this.#registry.getModel(providerId, modelId);
    if (!registryModel) throw new Error("Registry Selection 校验与 Model 索引结果不一致");
    return this.#createRegistryModel(provider, registryModel, { ...target, selection });
  };

  /**
   * The selection this factory will actually use. A provider the registry does
   * not own is a stale workspace/session memory, not a model choice: fall back
   * to the configured default so one renamed provider cannot fail every turn.
   * A selection that names an owned model but carries no reasoning level is
   * completed from the registry (lowest public tier), so one-shot API callers
   * (the Director consult) cannot brick a reasoning-required model. Any other
   * invalid selection (missing model, bad reasoning level value) still throws
   * with its protocol error.
   */
  #admitSelection(requested: ModelSelection): ModelSelection {
    const validation = this.#registry.validateSelection(requested);
    if (validation.ok) return requested;
    if (validation.code === "provider-not-found" && this.#fallbackSelection) {
      // The factory consumes a COMPLETE execution selection; the configured
      // default may carry no reasoning level, so complete it from the registry
      // exactly as the auxiliary paths do.
      const completed = completeAuxiliaryRegistryModelSelection(this.#registry, this.#fallbackSelection);
      if (this.#registry.validateSelection(completed).ok) {
        this.#onSubstitute?.(requested, completed);
        return completed;
      }
    }
    if (validation.code === "reasoning-level-missing") {
      const completed = completeAuxiliaryRegistryModelSelection(this.#registry, requested);
      if (this.#registry.validateSelection(completed).ok) {
        this.#onSubstitute?.(requested, completed);
        return completed;
      }
    }
    throw createRegistrySelectionProtocolError(validation);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
  }

  dispose(): void {
    this.#started = false;
  }

  #createRegistryModel(
    provider: Provider,
    registryModel: ProviderModel,
    target: Parameters<RuntimeModelFactory>[0],
  ): Model {
    const config = registryModel.config;
    // 输出预算属于单次请求，由 Agent 执行链显式决定，不能在 ModelFactory 中静默绑定。
    // Selection 的缺省补全（stale provider 回退、缺失思考档位补最低档）已在上面的
    // #admitSelection 边界完成；此处只消费已通过校验的完整 Selection。
    const normalReasoningLevel = target.selection.options!.reasoningLevel!;
    return this.#modelAdapter.createModel({
      providerId: provider.providerId,
      modelId: registryModel.modelId,
      providerConfig: provider.config,
      modelConfig: config,
      ...(provider.config.access.type === "zhipu-account" &&
      provider.config.access.mode === "off-peak"
        ? {
            requestDependencies: {
              requestAuth: {
                source: target.requestDependencies?.requestAuth?.source,
              },
            },
          }
        : {}),
      options: {
        reasoningLevel: normalReasoningLevel,
      },
    });
  }
}
