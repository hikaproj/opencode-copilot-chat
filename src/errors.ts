import { formatBilingualError } from "./error-translation";
import { parseRetryAfterMs } from "./models/auto";

export interface HttpResponseError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
}

export async function responseError(prefix: string, response: Response): Promise<HttpResponseError> {
  let detail = "";
  try {
    const payload = await response.clone().json() as { error?: unknown; message?: unknown };
    const value = payload.error ?? payload.message;
    if (typeof value === "string") detail = value;
    else if (value && typeof value === "object" && "message" in value && typeof value.message === "string") detail = value.message;
  } catch {
    try { detail = (await response.clone().text()).slice(0, 300); } catch { /* keep the status */ }
  }
  const error = new Error(`${prefix} (${response.status})${detail ? `: ${detail}` : ""}`) as HttpResponseError & { status?: number; retryAfterMs?: number };
  error.status = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  return error;
}

/**
 * Returns an Error whose message preserves the original text and appends a
 * Japanese translation when the error is not already in Japanese.
 */
export function withBilingualErrorTranslation(error: unknown, status?: number): Error {
  if (error instanceof Error) {
    const formatted = formatBilingualError(error.message, status);
    if (formatted === error.message) return error;
    const wrapped = new Error(formatted, { cause: error });
    wrapped.name = error.name;
    return wrapped;
  }
  return new Error(formatBilingualError(String(error), status));
}
