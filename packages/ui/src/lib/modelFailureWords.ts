/**
 * T-826: the fixed sentences the agent's failure classifier writes
 * (`apps/zcode-cli/packages/adapters/src/model/failure-classifier.ts`). They cross the process
 * border as English text, so the screen names the message here. A provider's own words are not
 * in this list and stay as they came.
 */
const MODEL_FAILURE_WORDS: Readonly<Record<string, string>> = {
  "Model request was cancelled.": "cancelled",
  "Model request timed out.": "timedOut",
  "Provider rate limited the model request.": "rateLimited",
  "Provider is overloaded.": "overloaded",
  "Provider authentication failed.": "signIn",
  "Model request exceeded the provider context window.": "tooLong",
  "Provider rejected the model request.": "rejected",
  "Provider returned a server error.": "server",
  "TLS validation failed for the provider request.": "tls",
  "Proxy connection failed for the provider request.": "proxy",
  "Network connection failed for the provider request.": "network",
  "Provider marked the model request as retryable.": "server",
  "Provider returned a business error.": "rejected",
  "Model request failed.": "failed",
  "Turn execution failed": "failed",
};

export const modelFailureMessageId = (message: string): string | null => {
  const name = MODEL_FAILURE_WORDS[message.trim()];
  return name ? `zcode.error.model.${name}` : null;
};
