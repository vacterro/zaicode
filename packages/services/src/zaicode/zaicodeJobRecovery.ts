import { classifyProviderFailure, isProviderQuotaExhaustionClass, type ZaicodeJob } from "@zcode/shared";

export const ZAICODE_JOB_RECOVERABLE_PREFIX = "recoverable: ";

function providerStop(error: string) {
  // 终态事件只带文本，仅读取明确的 HTTP 状态，不能把任意数字当作限流。
  const code = error.match(/(?:^|\bHTTP(?:\/\d(?:\.\d)?)?\s+)(402|429|500|502|503|504|529)\b/i)?.[1];
  return classifyProviderFailure({ message: error, statusCode: code ? Number(code) : undefined });
}

export function isZaicodeQueueOwnedJob(job: Pick<ZaicodeJob, "auditMetadata">): boolean {
  return !job.auditMetadata;
}

export function isZaicodeRecoverableRunError(error: string | undefined): boolean {
  if (!error) return false;
  if (/^(?:route_unavailable:|worker[_ ](?:crashed|exited)\b)/i.test(error)) return true;
  const classification = providerStop(error);
  return (
    isProviderQuotaExhaustionClass(classification) ||
    classification === "TEMPORARY_RATE_LIMIT" ||
    classification === "CONCURRENCY_LIMIT" ||
    classification === "PROVIDER_OVERLOADED" ||
    classification === "PROVIDER_UNAVAILABLE" ||
    classification === "NETWORK_FAILURE"
  );
}

// 只限制退避时间，不能用累计尝试次数永久停掉原任务。
function backoff(base: number, runs: number): number {
  return Math.min(3_600_000, base * 2 ** Math.min(7, Math.max(0, runs)));
}

export function isZaicodeJobAutoRecoverable(job: ZaicodeJob, now: number): boolean {
  if (job.status !== "blocked" || !isZaicodeQueueOwnedJob(job)) return false;
  if (job.error === "interrupted_by_restart" || job.error === "interrupted_by_shutdown") {
    // One restart resumes at once; a run that keeps dying with the app slows down instead of looping.
    return job.attempt <= 1 || now - job.updatedAt >= backoff(30_000, job.attempt - 2);
  }
  if (!job.error?.startsWith(ZAICODE_JOB_RECOVERABLE_PREFIX)) return false;
  const error = job.error.slice(ZAICODE_JOB_RECOVERABLE_PREFIX.length);
  const base = isProviderQuotaExhaustionClass(providerStop(error)) ? 300_000 : 30_000;
  return now - job.updatedAt >= backoff(base, job.attempt - 1);
}
