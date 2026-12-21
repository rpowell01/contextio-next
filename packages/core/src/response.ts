/**
 * Response parsing: extract token usage, model info, and finish reasons
 * from LLM API responses.
 *
 * Handles both streaming SSE and non-streaming JSON responses from:
 * - Anthropic Messages API
 * - OpenAI Chat Completions and Responses API
 * - Google Gemini, including Code Assist wrapper responses
 */

/** Parsed token usage from an API response. */
export interface ParsedResponseUsage {
  /** Input or prompt tokens, excluding cache reads where providers report them separately. */
  inputTokens: number;
  /** Output or completion tokens, excluding thinking tokens where providers report them separately. */
  outputTokens: number;
  /** Cache read tokens. */
  cacheReadTokens: number;
  /** Cache write tokens. */
  cacheWriteTokens: number;
  /** Reasoning or thinking tokens. */
  thinkingTokens: number;
  /** Model identifier. */
  model: string | null;
  /** Finish reasons, such as stop, length, or end_turn. */
  finishReasons: string[];
  /** Whether this was parsed as a streaming response. */
  stream: boolean;
}

function emptyUsage(stream = false): ParsedResponseUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    model: null,
    finishReasons: [],
    stream,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function asRecordArray(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter(isRecord);
}

function numberValue(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Approximate token counts by counting characters in the provided text.
 *
 * Divide by 4 as a rough heuristic:
 * - One token is roughly 4 characters for English text.
 * - Produced by:
	*   Claude 3.5 Sonnet / Haiku (Anthropic)
	*   GPT-4.1 / GPT-5 series (OpenAI)
	*   Gemini models (Google)
 *
 * This is intentionally loose; it is a upper bound when exact token counts
 * are unavailable.
 *
 * Always uses Math.max(..., 1) so we never return 0-token estimates. That
 * way the capture breakdown table always shows a non-zero value and the
 * Tokens/sec column stays sensible.
 */
export const ESTIMATED_TOKENS_PER_CHARACTER = 0.25;
export function estimateTokensFromText(text: string): number {
	const trimmed = text.trim();
	if (trimmed.length === 0) return 1;
	return Math.max(Math.round(trimmed.length * ESTIMATED_TOKENS_PER_CHARACTER), 1);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function readSseData(line: string): string | null {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("data:")) return null;
  const data = trimmed.slice(5);
  return (data.startsWith(" ") ? data.slice(1) : data).trim();
}

function hasSseData(body: string): boolean {
  return body.split("\n").some((line) => readSseData(line) !== null);
}

function setOpenAiUsage(
  result: ParsedResponseUsage,
  usage: Record<string, unknown>,
): void {
  result.inputTokens =
    numberValue(usage.input_tokens) ||
    numberValue(usage.prompt_tokens) ||
    result.inputTokens;
  result.outputTokens =
    numberValue(usage.output_tokens) ||
    numberValue(usage.completion_tokens) ||
    result.outputTokens;
  result.cacheReadTokens =
    numberValue(usage.cache_read_input_tokens) ||
    numberValue(asRecord(usage.input_tokens_details)?.cached_tokens) ||
    numberValue(asRecord(usage.prompt_tokens_details)?.cached_tokens) ||
    result.cacheReadTokens;
  result.cacheWriteTokens =
    numberValue(usage.cache_creation_input_tokens) || result.cacheWriteTokens;
  result.thinkingTokens =
    numberValue(usage.thinking_tokens) ||
    numberValue(usage.reasoning_tokens) ||
    numberValue(asRecord(usage.output_tokens_details)?.reasoning_tokens) ||
    numberValue(asRecord(usage.completion_tokens_details)?.reasoning_tokens) ||
    result.thinkingTokens;
}

function setGeminiUsage(
  result: ParsedResponseUsage,
  usage: Record<string, unknown>,
): void {
  const prompt = numberValue(usage.promptTokenCount);
  const cached = numberValue(usage.cachedContentTokenCount);
  result.inputTokens = Math.max(0, prompt - cached);
  result.outputTokens =
    numberValue(usage.candidatesTokenCount) ||
    Math.max(0, numberValue(usage.totalTokenCount) - prompt);
  result.cacheReadTokens = cached;
  result.thinkingTokens = numberValue(usage.thoughtsTokenCount);
}

function collectFinishReasons(candidates: unknown, field: string): string[] {
  const items = asRecordArray(candidates);
  if (!items) return [];
  return items
    .map((candidate) => stringValue(candidate[field]))
    .filter((value): value is string => value !== null);
}

/**
 * Extract the response ID from a response object.
 *
 * Works for both non-streaming JSON and Context Lens streaming wrapper
 * responses. For streaming, scans for response.created or response.completed
 * SSE events that carry the response object with its ID.
 */
export function extractResponseId(responseData: unknown): string | null {
  if (!responseData) return null;

  if (typeof responseData === "string") {
    const parsed = parseJsonObject(responseData.trim());
    if (!parsed) return null;
    return extractResponseId(parsed);
  }

  if (!isRecord(responseData)) return null;

  if (responseData.id) return String(responseData.id);
  if (responseData.response_id) return String(responseData.response_id);

  if (
    responseData.streaming === true &&
    typeof responseData.chunks === "string"
  ) {
    const lines = responseData.chunks.split("\n");
    for (const line of lines) {
      const data = readSseData(line);
      if (data === null || data === "[DONE]") continue;
      const parsed = parseJsonObject(data);
      if (!parsed) continue;
      const response = asRecord(parsed.response);
      if (response?.id) return String(response.id);
      if (
        (parsed.type === "response.completed" ||
          parsed.type === "response.created") &&
        parsed.id
      ) {
        return String(parsed.id);
      }
    }
  }

  return null;
}

/**
 * Parse token usage from an API response.
 *
 * Accepts direct JSON objects, raw JSON response body strings, raw SSE strings,
 * and Context Lens streaming wrapper objects of the form { streaming: true, chunks }.
 */
export function parseResponseUsage(responseData: unknown): ParsedResponseUsage {
  const result = emptyUsage(false);
  if (!responseData) return result;

  if (typeof responseData === "string") {
    const trimmed = responseData.trim();
    if (hasSseData(trimmed)) {
      return parseStreamingUsage(responseData, emptyUsage(true));
    }
    const parsed = parseJsonObject(trimmed);
    return parsed ? parseResponseUsage(parsed) : result;
  }

  if (!isRecord(responseData)) return result;

  if (
    responseData.streaming === true &&
    typeof responseData.chunks === "string"
  ) {
    return parseStreamingUsage(responseData.chunks, emptyUsage(true));
  }

  const usage = asRecord(responseData.usage);
  if (usage) {
    setOpenAiUsage(result, usage);
  }

  const response = asRecord(responseData.response);
  const responseUsage = asRecord(response?.usage);
  if (responseUsage) {
    setOpenAiUsage(result, responseUsage);
  }

  const geminiResp = responseData.usageMetadata ? responseData : response;
  const geminiUsage = asRecord(geminiResp?.usageMetadata);
  if (geminiUsage) {
    setGeminiUsage(result, geminiUsage);
  }

  result.model =
    stringValue(responseData.model) ||
    stringValue(responseData.modelVersion) ||
    stringValue(response?.model) ||
    stringValue(response?.modelVersion) ||
    null;

  const stopReason = stringValue(responseData.stop_reason);
  if (stopReason) {
    result.finishReasons = [stopReason];
  } else if (responseData.choices) {
    result.finishReasons = collectFinishReasons(responseData.choices, "finish_reason");
  } else if (responseData.candidates) {
    result.finishReasons = collectFinishReasons(responseData.candidates, "finishReason");
  } else if (geminiResp?.candidates) {
    result.finishReasons = collectFinishReasons(geminiResp.candidates, "finishReason");
  }

  return result;
}

function parseStreamingUsage(
  chunks: string,
  result: ParsedResponseUsage,
): ParsedResponseUsage {
  const lines = chunks.split("\n");
  for (const line of lines) {
    const data = readSseData(line);
    if (data === null || data === "[DONE]") continue;

    const parsed = parseJsonObject(data);
    if (!parsed) continue;

    if (parsed.type === "message_start") {
      const message = asRecord(parsed.message);
      result.model = stringValue(message?.model) || result.model;
      const usage = asRecord(message?.usage);
      if (usage) {
        result.inputTokens = numberValue(usage.input_tokens);
        result.cacheReadTokens = numberValue(usage.cache_read_input_tokens);
        result.cacheWriteTokens = numberValue(usage.cache_creation_input_tokens);
        result.thinkingTokens =
          numberValue(usage.thinking_tokens) || numberValue(usage.reasoning_tokens);
      }
    }

    if (parsed.type === "message_delta") {
      const delta = asRecord(parsed.delta);
      const stopReason = stringValue(delta?.stop_reason);
      if (stopReason) result.finishReasons = [stopReason];
      const usage = asRecord(parsed.usage);
      if (usage) {
        result.outputTokens = numberValue(usage.output_tokens) || result.outputTokens;
        result.thinkingTokens =
          numberValue(usage.thinking_tokens) ||
          numberValue(usage.reasoning_tokens) ||
          result.thinkingTokens;
      }
    }

    const response = asRecord(parsed.response);
    const openAiUsage = asRecord(parsed.usage) ?? asRecord(response?.usage);
    if (openAiUsage) {
      setOpenAiUsage(result, openAiUsage);
    }
    const choices = asRecordArray(parsed.choices) ?? asRecordArray(response?.choices);
    const choiceFinish = choices?.[0]?.finish_reason;
    if (typeof choiceFinish === "string") {
      result.finishReasons = [choiceFinish];
    }

    const geminiCarrier = parsed.usageMetadata ? parsed : response;
    const geminiUsage = asRecord(geminiCarrier?.usageMetadata);
    if (geminiUsage) {
      setGeminiUsage(result, geminiUsage);
    }
    const candidates =
      asRecordArray(parsed.candidates) ?? asRecordArray(response?.candidates);
    const candidateFinish = candidates?.[0]?.finishReason;
    if (typeof candidateFinish === "string") {
      result.finishReasons = [candidateFinish];
    }

    result.model =
      stringValue(parsed.modelVersion) ||
      stringValue(parsed.model) ||
      stringValue(response?.modelVersion) ||
      stringValue(response?.model) ||
      result.model;
  }

  return result;
}

/**
 * Provider-specific streaming token parser.
 *
 * Unlike parseResponseUsage, this function takes an explicit provider hint
 * and only checks for that provider's SSE format.
 */
export function parseStreamingTokens(
  body: string,
  provider: string,
): ParsedResponseUsage | null {
  const result = emptyUsage(true);

  const lines = body.split("\n");
  for (const line of lines) {
    const data = readSseData(line);
    if (data === null || data === "[DONE]") continue;

    const parsed = parseJsonObject(data);
    if (!parsed) continue;

    if (provider === "anthropic") {
      if (parsed.type === "message_start") {
        const message = asRecord(parsed.message);
        result.model = stringValue(message?.model) || result.model;
        const usage = asRecord(message?.usage);
        if (usage) {
          result.inputTokens = numberValue(usage.input_tokens);
          result.cacheReadTokens = numberValue(usage.cache_read_input_tokens);
          result.cacheWriteTokens = numberValue(usage.cache_creation_input_tokens);
          result.thinkingTokens =
            numberValue(usage.thinking_tokens) || numberValue(usage.reasoning_tokens);
        }
      }
      if (parsed.type === "message_delta") {
        const delta = asRecord(parsed.delta);
        const stopReason = stringValue(delta?.stop_reason);
        if (stopReason) result.finishReasons = [stopReason];
        const usage = asRecord(parsed.usage);
        if (usage) {
          result.outputTokens = numberValue(usage.output_tokens);
          result.thinkingTokens =
            numberValue(usage.thinking_tokens) ||
            numberValue(usage.reasoning_tokens) ||
            result.thinkingTokens;
        }
      }
    } else if (provider === "openai" || provider === "chatgpt") {
      const usage = asRecord(parsed.usage);
      if (usage && parsed.choices) {
        setOpenAiUsage(result, usage);
      }
      const choices = asRecordArray(parsed.choices);
      const finishReason = choices?.[0]?.finish_reason;
      if (typeof finishReason === "string") {
        result.finishReasons = [finishReason];
      }
    } else if (provider === "gemini") {
      const usage = asRecord(parsed.usageMetadata);
      if (usage) setGeminiUsage(result, usage);
      const candidates = asRecordArray(parsed.candidates);
      const finishReason = candidates?.[0]?.finishReason;
      if (typeof finishReason === "string") {
        result.finishReasons = [finishReason];
      }
      result.model = stringValue(parsed.modelVersion) || result.model;
    }
  }

  if (
    result.inputTokens === 0 &&
    result.outputTokens === 0 &&
    result.cacheReadTokens === 0 &&
    result.cacheWriteTokens === 0 &&
    result.thinkingTokens === 0
  ) {
    return null;
  }

  return result;
}

// --- Rate limit detection ---

/**
 * Keywords that indicate rate limiting in error messages or response bodies.
 */
const RATE_LIMIT_KEYWORDS = [
  "rate limit",
  "ratelimit",
  "rate-limit",
  "too many requests",
  "quota exceeded",
  "throttle",
];

/**
 * Result of rate limit detection.
 */
export interface RateLimitDetection {
  /** Whether rate limiting was detected. */
  isRateLimited: boolean;
  /** The HTTP status code if available (e.g. 429). */
  statusCode: number | null;
  /** Human-readable reason for the detection. */
  reason: string | null;
  /** Retry-After delay in milliseconds, if advertised by the server. */
  retryAfter: number | null;
  /** Detected provider when identifiable (anthropic/openai), otherwise null. */
  provider: "anthropic" | "openai" | null;
}

/**
 * Input shape for rate limit detection. Accepts HTTP response-like objects
 * (status/statusCode, headers, body) as well as a ResponseContext.
 */
export interface RateLimitInput {
  status?: number;
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  body?: string;
}

function headerValue(
  headers: RateLimitInput["headers"] | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const value = headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function parseRetryAfter(value: string | undefined): number | null {
  if (!value) return null;
  // Retry-After is expressed in seconds per HTTP spec.
  const parsed = Number(value);
  if (Number.isFinite(parsed)) return parsed * 1000;
  // Fallback: treat as an HTTP date.
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return date - Date.now();
  return null;
}

function containsRateLimitKeyword(text: string): boolean {
  const lower = text.toLowerCase();
  return RATE_LIMIT_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * Detect rate limiting in an API response.
 *
 * Checks for:
 * - HTTP 429 Too Many Requests status code
 * - 'rate_limit_error' error type (Anthropic SSE and OpenAI error bodies)
 * - Rate limit keywords in error messages/bodies ("rate limit", "too many
 *   requests", "quota exceeded", "throttle", etc.)
 *
 * Works for both streaming (SSE) and non-streaming JSON response bodies.
 *
 * @example
 * ```ts
 * const result = detectRateLimit({
 *   status: 429,
 *   headers: { "retry-after": "30" },
 *   body: '{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}',
 * });
 * // { isRateLimited: true, statusCode: 429, reason: "HTTP 429 Too Many Requests", retryAfter: 30000, provider: null }
 * ```
 */
export function detectRateLimit(input: RateLimitInput): RateLimitDetection {
  const statusCode = input.status ?? input.statusCode ?? null;
  const headers = input.headers;
  const body = input.body ?? "";

  // HTTP 429 Too Many Requests
  if (statusCode === 429) {
    return {
      isRateLimited: true,
      statusCode: 429,
      reason: "HTTP 429 Too Many Requests",
      retryAfter: parseRetryAfter(headerValue(headers, "retry-after")),
      provider: null,
    };
  }

  // Try to parse the body as JSON for structured rate limit errors.
  let parsed: Record<string, unknown> | null = null;
  if (body) {
    try {
      const candidate = JSON.parse(body);
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        !Array.isArray(candidate)
      ) {
        parsed = candidate;
      }
    } catch {
      // Not JSON; fall through to raw body checks below.
    }
  }

  if (parsed) {
    // Anthropic SSE style: { type: "rate_limit_error", ... }
    // or { type: "error", error: { type: "rate_limit_error", ... } }
    const topLevelType =
      typeof parsed.type === "string" ? parsed.type : undefined;
    if (
      topLevelType &&
      (topLevelType.toLowerCase().includes("rate_limit") ||
        topLevelType.toLowerCase().includes("ratelimit") ||
        topLevelType.toLowerCase().includes("rate-limit"))
    ) {
      return {
        isRateLimited: true,
        statusCode: null,
        reason: `Rate limit error type: ${topLevelType}`,
        retryAfter: null,
        provider: "anthropic",
      };
    }

    // Anthropic/OpenAI error object: { error: { type: "rate_limit_error", ... } }
    // or { error: { code: "rate_limit_error", ... } }
    const error = asRecord(parsed.error);
    if (error) {
      const errorType =
        typeof error.type === "string" ? error.type : undefined;
      const errorCode =
        typeof error.code === "string" ? error.code : undefined;
      const errorTypeLower = errorType?.toLowerCase() ?? "";
      const errorCodeLower = errorCode?.toLowerCase() ?? "";
      const isRateLimitType =
        errorTypeLower.includes("rate_limit") ||
        errorTypeLower.includes("ratelimit") ||
        errorTypeLower.includes("rate-limit");
      const isRateLimitCode =
        errorCodeLower.includes("rate_limit") ||
        errorCodeLower.includes("ratelimit") ||
        errorCodeLower.includes("rate-limit");

      if (isRateLimitType || isRateLimitCode) {
        const provider:
          | "anthropic"
          | "openai"
          | null = errorCodeLower.includes("rate_limit")
          ? "openai"
          : "anthropic";
        return {
          isRateLimited: true,
          statusCode: null,
          reason: `Rate limit error (error${errorType ? ".type" : ".code"}: ${errorType ?? errorCode})`,
          retryAfter: null,
          provider,
        };
      }

      // OpenAI style: error.message contains rate limit keywords.
      const errorMessage =
        typeof error.message === "string" ? error.message : undefined;
      if (errorMessage && containsRateLimitKeyword(errorMessage)) {
        return {
          isRateLimited: true,
          statusCode: null,
          reason: `Rate limit error message: ${errorMessage}`,
          retryAfter: null,
          provider: "openai",
        };
      }
    }

    // Top-level message with rate limit keywords.
    const message =
      typeof parsed.message === "string" ? parsed.message : undefined;
    if (message && containsRateLimitKeyword(message)) {
      return {
        isRateLimited: true,
        statusCode: null,
        reason: `Rate limit message: ${message}`,
        retryAfter: null,
        provider: null,
      };
    }
  }

  // Raw body / SSE fallback: check for rate limit keywords in the text.
  if (body && containsRateLimitKeyword(body)) {
    return {
      isRateLimited: true,
      statusCode,
      reason: "Rate limit keyword in response body",
      retryAfter: null,
      provider: null,
    };
  }

  return {
    isRateLimited: false,
    statusCode,
    reason: null,
    retryAfter: null,
    provider: null,
  };
}

/**
 * Convenience helper that returns true when rate limiting is detected.
 *
 * Accepts the same input shape as {@link detectRateLimit}. Works for both
 * streaming (SSE) and non-streaming responses.
 *
 * @example
 * ```ts
 * if (isRateLimited({ status: proxyRes.statusCode, headers, body: respBody })) {
 *   // handle rate limiting
 * }
 * ```
 */
export function isRateLimited(input: RateLimitInput): boolean {
  return detectRateLimit(input).isRateLimited;
}
