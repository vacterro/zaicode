// ============================================================
// workflow 并发天花板：默认不按机器设限
// ============================================================
// 操作员 2026-12-17：ZAICODE 默认要用多少子代理就用多少。天花板就是协议的
// maxConcurrencyCeiling（只挡坏载荷），不再按 `min(16, availableParallelism() − 2)`
// 给脚本的大小设一个机器上限。默认不设限后，脚本要多少个子代理同时跑就给多少；
// 运行时按 provider 的 429 / 过载信号回退与恢复的自适应并发控制器仍在（见
// `ConcurrencyController`），provider 的额度由它自己守着。
// 公式仍收在一个函数里：run 上界与治理器桶天花板必须对得上。

/** 与 shared `WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling` 同值：不按机器设限，只挡坏载荷。 */
export const WORKFLOW_CONCURRENCY_CEILING_MAX = 1_024;

/**
 * 并发天花板。`availableParallelism` 参数保留给旧调用方，不再参与计算。
 */
export function resolveWorkflowConcurrencyCeiling(
  _availableParallelism?: () => number,
): number {
  return WORKFLOW_CONCURRENCY_CEILING_MAX;
}
