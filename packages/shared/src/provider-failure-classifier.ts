/**
 * Authoritative provider failure classifier.
 *
 * Normalizes vendor and transport error signals into a closed failure classification taxonomy.
 * Handles rate limits, quota exhaustions, server overloads, and network boundaries cleanly.
 */

export type ProviderFailureClassification =
  | "PLAN_EXHAUSTED"
  | "CREDITS_EXHAUSTED"
  | "MODEL_QUOTA_EXHAUSTED"
  | "ACCOUNT_QUOTA_EXHAUSTED"
  | "TEMPORARY_RATE_LIMIT"
  | "CONCURRENCY_LIMIT"
  | "PROVIDER_OVERLOADED"
  | "PROVIDER_UNAVAILABLE"
  | "NETWORK_FAILURE"
  | "AUTH_FAILURE"
  | "INVALID_MODEL"
  | "UNKNOWN";

export interface ProviderFailureInput {
  providerId?: string;
  modelId?: string;
  accountId?: string;
  statusCode?: number;
  reason?: string;
  retryable?: boolean;
  message?: string;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  retryAfterMs?: number;
  vendorResetAt?: number;
  routerUpstreamIdentity?: string;
  requestId?: string;
  turnId?: string;
  sessionId?: string;
}

const PLAN_EXHAUSTION_PATTERNS = [
  /usage limit exceeded/i,
  /go usage limit/i,
  /go_usage_limit/i,
  /plan usage limit/i,
  /plan limit exceeded/i,
  /insufficient_quota/i,
  /exceeded_current_quota/i,
  /free tier limit/i,
  /daily free limit/i,
];

const CREDITS_EXHAUSTION_PATTERNS = [
  /credit balance exhausted/i,
  /out of credit/i,
  /insufficient balance/i,
  /insufficient credit/i,
  /credits exhausted/i,
  /no remaining credit/i,
];

const ACCOUNT_SPEND_PATTERNS = [
  /organization spend limit/i,
  /project spend limit/i,
  /organization usage limit/i,
  /account spend limit/i,
  /account usage limit/i,
  /billing limit reached/i,
];

const MODEL_QUOTA_PATTERNS = [
  /model-exhausted/i,
  /daily-exhausted/i,
  /model quota exhausted/i,
  /model daily limit/i,
  /model rate limit/i,
];

const CONCURRENCY_PATTERNS = [
  /concurrent-limit/i,
  /concurrency limit/i,
  /too many concurrent/i,
  /concurrent request limit/i,
  /rate_limit_concurrent/i,
];

const OVERLOAD_PATTERNS = [
  /overloaded/i,
  /at capacity/i,
  /temporarily unavailable/i,
  /server is busy/i,
];

/**
 * Classify a provider failure against authoritative error semantics.
 * Note: A retryable HTTP 429 request and an exhausted plan/quota are not mutually exclusive.
 * When explicit exhaustion markers are present, PLAN_EXHAUSTED / CREDITS_EXHAUSTED / etc. take precedence.
 */
export function classifyProviderFailure(input: ProviderFailureInput): ProviderFailureClassification {
  const code = (input.providerErrorCode ?? "").trim();
  const text = [
    input.message ?? "",
    input.providerErrorMessage ?? "",
    code,
  ].filter(Boolean).join(" ");

  // HTTP 402 says one thing only: this account cannot pay for the request.
  if (input.statusCode === 402) return "CREDITS_EXHAUSTED";

  // 1. Specific Business Codes & Patterns for Plan / Account / Credit Exhaustion
  // (Only when not a 5xx/4xx transport failure)
  const is5xx = typeof input.statusCode === "number" && input.statusCode >= 500 && input.statusCode !== 529;
  const is4xxNot429 = typeof input.statusCode === "number" && input.statusCode >= 400 && input.statusCode < 500 && input.statusCode !== 429;

  if (!is5xx && !is4xxNot429) {
    if (
      code === "insufficient_quota" ||
      code === "exceeded_current_quota_error" ||
      code === "2056" ||
      PLAN_EXHAUSTION_PATTERNS.some((p) => p.test(text))
    ) {
      return "PLAN_EXHAUSTED";
    }

    if (
      code === "credit_balance_exhausted" ||
      CREDITS_EXHAUSTION_PATTERNS.some((p) => p.test(text))
    ) {
      return "CREDITS_EXHAUSTED";
    }

    if (
      code === "organization_spend_limit_exceeded" ||
      code === "project_spend_limit_exceeded" ||
      code === "organization_usage_limit_exceeded" ||
      ACCOUNT_SPEND_PATTERNS.some((p) => p.test(text))
    ) {
      return "ACCOUNT_QUOTA_EXHAUSTED";
    }

    if (
      code === "3008" ||
      code === "3009" ||
      code === "3010" ||
      CONCURRENCY_PATTERNS.some((p) => p.test(text))
    ) {
      return "CONCURRENCY_LIMIT";
    }

    if (
      code === "1308" ||
      code === "1310" ||
      code === "1313" ||
      MODEL_QUOTA_PATTERNS.some((p) => p.test(text))
    ) {
      return "MODEL_QUOTA_EXHAUSTED";
    }
  }

  // 2. Network / Timeout
  if (
    input.reason === "network" ||
    input.reason === "network_error" ||
    input.reason === "timeout" ||
    input.reason === "stale_connection" ||
    input.reason === "proxy_error" ||
    input.reason === "tls_error" ||
    code === "network_error" ||
    /socket|hang up|econnrefused|etimedout|network/i.test(text)
  ) {
    return "NETWORK_FAILURE";
  }

  // 3. Server errors / Provider unavailable (500, 502, 503, 504)
  if (
    is5xx ||
    input.reason === "server_error" ||
    code === "500" ||
    code === "1120" ||
    code === "1230"
  ) {
    return "PROVIDER_UNAVAILABLE";
  }

  // 4. Authentication / Authorization (401, 403)
  if (
    input.statusCode === 401 ||
    input.statusCode === 403 ||
    input.reason === "auth_failed" ||
    input.reason === "auth_refresh" ||
    code === "1006" ||
    code === "3007" ||
    /auth/i.test(code) ||
    /invalid api key|unauthorized|forbidden/i.test(text)
  ) {
    return "AUTH_FAILURE";
  }

  // 5. Invalid model / Not found (404) / Invalid request
  if (
    input.statusCode === 404 ||
    input.reason === "model_not_found" ||
    input.reason === "invalid_request" ||
    code === "3006" ||
    code === "3001" ||
    /model.*not.*found|notfound|invalid.*request/i.test(code) ||
    /model does not exist|not found|malformed/i.test(text)
  ) {
    return "INVALID_MODEL";
  }

  // 6. Overloaded (529 or server capacity)
  if (
    input.statusCode === 529 ||
    input.reason === "provider_overloaded" ||
    code === "1312" ||
    OVERLOAD_PATTERNS.some((p) => p.test(text))
  ) {
    return "PROVIDER_OVERLOADED";
  }

  // 7. HTTP 429 / Rate limiting without explicit plan exhaustion proof
  if (input.statusCode === 429 || (input.reason === "rate_limited" && (!input.statusCode || input.statusCode === 429))) {
    // If retryable is explicitly false, this is a non-retryable quota/plan exhaustion
    if (input.retryable === false) {
      return "PLAN_EXHAUSTED";
    }
    // If text specifically names usage/quota even without known code
    if (/usage|quota|limit/i.test(text) && !/burst|per minute|rpm|tpm/i.test(text)) {
      if (input.providerId === "opencode-go-responses" || /opencode/i.test(input.providerId ?? "")) {
        return "PLAN_EXHAUSTED";
      }
    }
    return "TEMPORARY_RATE_LIMIT";
  }

  // 7. Network / Timeout
  if (
    input.reason === "network_error" ||
    input.reason === "timeout" ||
    input.reason === "proxy_error" ||
    input.reason === "tls_error" ||
    code === "1234" ||
    code === "408" ||
    code === "504"
  ) {
    return "NETWORK_FAILURE";
  }

  return "UNKNOWN";
}

/**
 * Returns true if the classification represents an exhausted quota / credit / plan.
 */
export function isProviderQuotaExhaustionClass(
  classification: ProviderFailureClassification,
): boolean {
  return (
    classification === "PLAN_EXHAUSTED" ||
    classification === "CREDITS_EXHAUSTED" ||
    classification === "MODEL_QUOTA_EXHAUSTED" ||
    classification === "ACCOUNT_QUOTA_EXHAUSTED"
  );
}
