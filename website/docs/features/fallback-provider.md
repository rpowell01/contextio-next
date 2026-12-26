---
layout: doc
---

# Fallback Provider

Detects failure responses and automatically falls back to a configured model on the **same provider**. Works for both streaming (SSE) and non-streaming responses.

## Overview

When a provider returns a failure response (HTTP status code >= 400), the proxy:

1. **Detects** failures using `detectRateLimit()` — checks HTTP 429 status, `rate_limit_error` error types, and provider-specific error patterns (Anthropic/OpenAI)
2. **Retries** the request on the **same provider and same model** using exponential backoff with jitter (retry plugin)
3. **Activates model-only fallback** — if all retries are exhausted, the proxy switches to a configured fallback model on the **same provider** for the current session
4. **Subsequent requests** in the same session automatically use the fallback model
5. **Injects** `x-contextio-failed`, `x-contextio-rate-limited`, and `x-contextio-retry-after` headers into proxied responses

```
Request 1 → Primary Model → Failed? ──Yes──► Retry (backoff, same provider/model)
                                       │              │
                                       │              No ──► Return to client
                                       │
                                       No ──► Return to client
                                       │
                                       All retries exhausted ──► Activate fallback model
                                                                │
Request 2+ (same session) → Fallback Model (automatic routing)
```

> **Model-only fallback is automatic and session-scoped.** When the primary model fails, the proxy switches to the configured fallback model on the **same provider** for all subsequent requests in that session. API keys are sent per-request in headers, so the provider cannot change — only the model changes. No client-side logic is needed.

## Configuration

### Settings UI

Navigate to **Settings → Fallback Model Configuration** in the web UI. For each provider, configure:

| Field | Description |
|-------|-------------|
| `enabled` | Whether fallback is enabled for this provider |
| `fallbackModel` | The model to use when falling back (must be on the same provider) |

> **Note:** The `fallbackProvider` field from previous versions is **deprecated and ignored**. Fallback is now model-only within the same provider. The `fallbackProvider` field is automatically stripped from stored settings on save.

### Settings JSON Format

```json
{
  "fallbackProviders": {
    "nvidia": {
      "enabled": true,
      "fallbackModel": "nvidia/nemotron-3.5-super-vl-120b-a12b"
    },
    "anthropic": {
      "enabled": true,
      "fallbackModel": "claude-3-5-sonnet"
    },
    "openai": {
      "enabled": false,
      "fallbackModel": ""
    }
  }
}
```

### Environment Variables

<|end|> Variable | Default | Description |
|----------|---------|-------------|
| `CONTEXTIO_ENABLE_RATE_LIMITER` | `true` | Master switch for rate limiter + retry |
| `CONTEXTIO_RATE_LIMIT_<PROVIDER>_MAX_REQUESTS` | `60` | Max requests per window per provider |
| `CONTEXTIO_RATE_LIMIT_<PROVIDER>_WINDOW_MS` | `60000` | Time window in milliseconds |
| `CONTEXTIO_RATE_LIMIT_<PROVIDER>_BUFFER` | `10` | Burst buffer capacity |
| `CONTEXTIO_RETRY_MAX_ATTEMPTS` | `3` | Max retry attempts (original + retries) |
| `CONTEXTIO_RETRY_BASE_DELAY_MS` | `500` | Base delay for exponential backoff |
| `CONTEXTIO_RETRY_MAX_DELAY_MS` | `30000` | Cap on retry delay |
| `CONTEXTIO_RETRY_JITTER_FACTOR` | `0.1` | Randomization factor (0-1) |
| `CONTEXTIO_RETRY_RETRYABLE_STATUS_CODES` | `429,500,502,503,504` | Retryable HTTP status codes |

## Behavior Patterns

### 1. Same-Provider Retry (Default)

When a provider returns any HTTP failure response (status code >= 400) or a `rate_limit_error`, the retry plugin retries the request on the **same provider and same model** with exponential backoff. This handles transient failures where waiting briefly allows the request to succeed.

```
Attempt 1: HTTP 500 → wait 500ms → Attempt 2: HTTP 429 → wait 1000ms → Attempt 3: success
```

### 2. Model-Only Fallback (Automatic)

If all retries are exhausted and fallback is enabled for the provider, the proxy activates model-only fallback:

1. The session is marked as in fallback mode
2. The request is immediately re-issued with the fallback model
3. All subsequent requests in the same session automatically use the fallback model
4. If the fallback model also fails, the error is returned (no further retry)

```
Request 1: HTTP 404 → retry (backoff, same model) → exhausted → activate fallback → retry with fallback model → success
Request 2: primary model fails → fallback model used automatically → success
Request 3: primary model fails → fallback model used automatically → success
```

> **How it works:** The proxy inspects every outbound request body. If the session is in fallback mode, it replaces the `model` field with the configured fallback model. This happens transparently — the client does not need to change anything.
### 3. Streaming Response Fallback

For streaming (SSE) responses, failure detection works on the buffered SSE body. The proxy detects `rate_limit_error` events in the stream and can trigger retry (and fallback) before the stream completes.

```
Stream: data: {...} → data: {"error": {"type": "rate_limit_error"}} → detect → retry → fallback
```

### 4. Rate Limit Headers

When rate limiting is detected, the proxy injects these headers into the response:

| Header | When Set | Example Value |
|--------|----------|---------------|
| `x-contextio-failed` | Primary provider returned failure (status >= 400) | `"true"` |
| `x-contextio-rate-limited` | Rate limit detected in response (HTTP 429 or provider-specific) | `"true"` |
| `x-contextio-retry-after` | Rate limit detected + Retry-After header present | `"30000"` (ms) |

## API Changes

### New Core Exports (`@contextio/core`)

#### `detectRateLimit(input)`

Detects rate limiting in an API response. Returns a `RateLimitDetection` object.

```typescript
import { detectRateLimit, type RateLimitInput, type RateLimitDetection } from '@contextio/core';

const result: RateLimitDetection = detectRateLimit({
  status: 429,
  headers: { 'retry-after': '30' },
  body: '{"error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}',
});

// result.isRateLimited === true
// result.statusCode === 429
// result.retryAfter === 30000  // milliseconds
// result.provider === null
```

**Detection rules (in order):**
1. HTTP 429 status code → rate limited
2. `type: "rate_limit_error"` in body (Anthropic SSE style)
3. `error.type` or `error.code` containing `rate_limit` (Anthropic/OpenAI)
4. `error.message` containing rate limit keywords ("rate limit", "too many requests", "quota exceeded", "throttle")
5. Top-level `message` containing rate limit keywords
6. Raw body/SSE text containing rate limit keywords

#### `isRateLimited(input)`

Convenience boolean helper. Returns `true` when rate limiting is detected.

```typescript
import { isRateLimited } from '@contextio/core';

if (isRateLimited({ status: proxyRes.statusCode, headers, body: respBody })) {
  // Handle rate limiting
}
```

#### Types

```typescript
interface RateLimitInput {
  status?: number;
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  body?: string;
}

interface RateLimitDetection {
  isRateLimited: boolean;
  statusCode: number | null;
  reason: string | null;
  retryAfter: number | null;  // milliseconds
  provider: "anthropic" | "openai" | null;
}
```

### Session Manager Integration

The `SessionManager` tracks per-session fallback state:

```typescript
import { SessionManager } from '@contextio/core';

const sessionManager = new SessionManager();

// Check if session is in fallback mode
const isFallback = sessionManager.isFallbackActive(sessionId);

// Get session state
const session = sessionManager.getSession(sessionId);
if (session?.isFallbackActive) {
  console.log(`Using fallback model: ${session.fallbackModel}`);
}
```

## Troubleshooting

### Scenario: Fallback Not Triggering

**Symptoms:** Provider returns 404/500 but no fallback occurs.

| Cause | Check | Fix |
|-------|-------|-----|
| Fallback not enabled | Settings UI | Enable fallback for the provider |
| No fallback model configured | Settings UI | Set a fallback model (same provider) |
| Session manager not wired | Server startup logs | Verify `sessionManager` is passed to `createProxyHandler` |
| Fallback already active | Debug logs | Check if `isAlreadyInFallback=true` — subsequent failures don't retry again |

### Scenario: Fallback Model Also Failing

**Symptoms:** First fallback succeeds but subsequent requests still fail.

**Explanation:** Once fallback is activated, all requests use the fallback model. If the fallback model also fails, the error is returned without further retry. Check:
- Is the fallback model name correct?
- Does the API key have access to the fallback model?
- Is the fallback model available on the provider?

### Scenario: Settings Still Show Legacy `fallbackProvider`

**Symptoms:** Debug logs show `fallbackProvider: "kilo"` in stored settings.

**Explanation:** This is legacy data from before the model-only fallback change. The `fallbackProvider` field is **ignored** by the current code — only `fallbackModel` matters. The field is automatically stripped from stored settings on the next save. You can safely ignore it.

### Scenario: All Requests Returning 429

**Symptoms:** Every request returns HTTP 429, retry doesn't help.

| Cause | Check | Fix |
|-------|-------|-----|
| All providers have tight limits | `CONTEXTIO_RATE_LIMIT_*_MAX_REQUESTS` | Increase limits or add buffer |
| Shared IP across providers | Upstream rate limits by IP | Contact providers for higher quotas |
| Retry storm | `CONTEXTIO_RETRY_MAX_ATTEMPTS` too high | Reduce to 2-3, add jitter |
| Buffer too small | `CONTEXTIO_RATE_LIMIT_*_BUFFER` | Increase to 10-50 for burst traffic |

### Scenario: High Latency from Retries

**Symptoms:** Requests take seconds due to retry backoff.

| Cause | Check | Fix |
|-------|-------|-----|
| High base delay | `CONTEXTIO_RETRY_BASE_DELAY_MS` | Reduce to 250-500ms |
| Too many attempts | `CONTEXTIO_RETRY_MAX_ATTEMPTS` | Reduce to 2-3 |
| No jitter | `CONTEXTIO_RETRY_JITTER_FACTOR` | Set to 0.1-0.2 to spread retries |

## Disabling Fallback

To disable fallback for a specific provider, set `enabled: false` in settings:

```json
{
  "fallbackProviders": {
    "nvidia": {
      "enabled": false,
      "fallbackModel": ""
    }
  }
}
```

To disable rate limiting and retry entirely:

```bash
CONTEXTIO_ENABLE_RATE_LIMITER=false
```

## Related Documentation

- [Rate Limiting](/features/rate-limiting) — Token bucket algorithm and configuration
- [Retry Plugin](/configuration/retry-plugin) — Exponential backoff and streaming error detection
- [NVIDIA Worker Retry](/features/nvidia-retry) — Provider-specific retry for ResourceExhausted
- [Provider Configuration](/api/providers) — Provider priority, base URLs, and API keys