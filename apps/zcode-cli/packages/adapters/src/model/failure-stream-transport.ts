import {
  ModelErrorCode,
  ModelFailureReason as ModelFailureReasonValue,
  ModelRetryReason as ModelRetryReasonValue,
  type ModelErrorCode as ModelErrorCodeType,
  type ModelFailureReason,
  type ModelRetryReason,
} from "@zcode/contracts";

export type StreamTransportFailure = {
  code: ModelErrorCodeType;
  message: string;
  reason: ModelFailureReason;
  retryReason: ModelRetryReason;
  retryable: boolean;
  statusCode?: number;
};

/**
 * 流式传输中断与响应结构破损是两类不同的失败：前者连接在提交前断开，
 * 重试是安全的；后者模型返回了无法解析的结构，盲目重放只会原样失败。
 * 这里把两类判定收口，供分类链路与观测链路复用同一结论。
 */
const MALFORMED_RESPONSE_PATTERN =
  /malformed|syntaxerror|parse error|invalid json|schema mismatch|schema validation|invalid tool|unrecognized_keys|missing required field/i;

const STREAM_TRANSPORT_PATTERN =
  /stream_transport_error|stream broken|stream disconnect|socket hang up|econnreset|connection closed prematurely|premature close|unexpected end of file|sse connection|sse stream/i;

function isStreamTransportError(unwrapped: unknown, message: string): boolean {
  return (
    STREAM_TRANSPORT_PATTERN.test(message) ||
    Boolean((unwrapped as { isStreamDisconnect?: boolean } | undefined)?.isStreamDisconnect)
  );
}

function readFailureMessage(unwrapped: unknown, fallback: string): string {
  return unwrapped instanceof Error ? unwrapped.message : fallback;
}

function classifyStreamTransportCodeFailure(
  unwrapped: unknown,
  statusCode: number | undefined,
): StreamTransportFailure {
  return {
    code: ModelErrorCode.ModelRequestFailed,
    message: readFailureMessage(unwrapped, "Stream transport error."),
    reason: ModelFailureReasonValue.NetworkError,
    retryReason: ModelRetryReasonValue.NetworkError,
    retryable: true,
    statusCode: statusCode ?? 200,
  };
}

function classifyInvalidModelResponseFailure(
  unwrapped: unknown,
  statusCode: number | undefined,
): StreamTransportFailure {
  const message = readFailureMessage(unwrapped, String(unwrapped ?? ""));
  const isMalformedStructure = MALFORMED_RESPONSE_PATTERN.test(message);
  const isExplicitStreamTransport = !isMalformedStructure && isStreamTransportError(unwrapped, message);
  return {
    code: ModelErrorCode.InvalidModelResponse,
    message: readFailureMessage(unwrapped, "Model returned an invalid response."),
    reason: isExplicitStreamTransport
      ? ModelFailureReasonValue.NetworkError
      : ModelFailureReasonValue.InvalidRequest,
    retryReason: isExplicitStreamTransport
      ? ModelRetryReasonValue.NetworkError
      : ModelRetryReasonValue.ServerError,
    retryable: isExplicitStreamTransport,
    statusCode,
  };
}

export function classifyStreamTransportFailure(
  unwrapped: unknown,
  code: string | undefined,
  statusCode: number | undefined,
): StreamTransportFailure | undefined {
  const message = readFailureMessage(unwrapped, "");
  if (code === "stream_transport_error" || message.includes("stream_transport_error")) {
    return classifyStreamTransportCodeFailure(unwrapped, statusCode);
  }
  if (code === ModelErrorCode.InvalidModelResponse) {
    return classifyInvalidModelResponseFailure(unwrapped, statusCode);
  }
  return undefined;
}
