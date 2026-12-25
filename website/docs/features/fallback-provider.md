---
layout: doc
---

# Fallback Provider

Detects failure responses and automatically retries them — first on the same provider using exponential backoff, then on a configured fallback provider. Works for both streaming (SSE) and non-streaming responses.

## Overview

When a provider returns a failure response (HTTP status code >= 400), the proxy:

1. **Detects** failures using `detectRateLimit()` — checks HTTP 429 status, `rate_limit_error` error types, and provider-specific error patterns (Anthropic/OpenAI)
2. **Retries** the request on the **same provider** using exponential backoff with jitter (retry plugin)
3. **Activates cross-provider fallback** for subsequent requests in the same session — routing them to the configured fallback provider's upstream automatically
4. **Injects** `x-contextio-failed`, `x-contextio-rate-limited`, and `x-contextio-retry-after` headers into proxied responses

```
Request 1 → Primary Provider → Failed? ──Yes──► Retry (backoff, same provider)
                                       │              │
                                       │              No ──► Return to client
                                       │
                                       No ──► Return to client
                                       │
                                       All retries exhausted ──► Activate fallback for session

Request 2+ (same session) → Fallback Provider (automatic routing)
```

> **Cross-provider fallback is automatically implemented**. When the primary provider fails, the proxy automatically routes subsequent requests in the same session to the configured fallback provider. No client-side logic is needed.

## Configuration Options

### Environment Variables

| Variable | Default | Description |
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

### Provider Selection Order

The proxy classifies requests to a single provider using detection heuristics (path, headers, auth patterns). When the primary provider fails, **automatic cross-provider fallback** routes subsequent requests in the same session to the configured fallback provider.

The detection order in `routing.ts` is:

1. Custom providers (via `baseUrlOverrideHeader`)
2. ChatGPT backend (`/api/`, `/backend-api/`, `/codex/`)
3. Anthropic Messages API (`/v1/messages`)
4. Vertex AI
5. Gemini
6. NVIDIA (header or token prefix)
7. OpenRouter, Kilo, OpenAI (headers)
8. OpenAI (path patterns and auth patterns)
9. Unknown (catch-all)

The proxy handles cross-provider fallback automatically for subsequent requests in the same session. Client-side logic is not required but can be used for additional strategies (see [Cross-Provider Fallback](#cross-provider-fallback)).

### Per-Provider Rate Limit Overrides

```bash
# Stricter limits for primary provider
CONTEXTIO_RATE_LIMIT_ANTHROPIC_MAX_REQUESTS=30
CONTEXTIO_RATE_LIMIT_ANTHROPIC_WINDOW_MS=60000
CONTEXTIO_RATE_LIMIT_ANTHROPIC_BUFFER=5

# More generous limits for fallback provider
CONTEXTIO_RATE_LIMIT_OPENAI_MAX_REQUESTS=200
CONTEXTIO_RATE_LIMIT_OPENAI_WINDOW_MS=60000
CONTEXTIO_RATE_LIMIT_OPENAI_BUFFER=50
```

### Programmatic Configuration

```typescript
import { createProxy, createRetryPlugin, createRateLimiterPlugin } from '@contextio/proxy';

const retry = createRetryPlugin({
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 30000,
  jitterFactor: 0.1,
  retryableStatusCodes: [429, 500, 502, 503, 504],
  providerOverrides: {
    anthropic: { maxAttempts: 5, baseDelayMs: 1000 },  // More retries for primary
    openai:    { maxAttempts: 3, baseDelayMs: 500 },    // Standard for secondary
  },
  onRetry: (attempt, error, delay, request) => {
    console.log(`Provider ${request.provider} rate limited, retry ${attempt} after ${delay}ms`);
  },
  onRetryExhausted: (error, request) => {
    console.error(`Provider ${request.provider} exhausted all retries`);
    // Cross-provider fallback is handled automatically by the proxy.
    // This hook is available for custom logic if needed.
  },
});

const rateLimiter = createRateLimiterPlugin({
  defaults: { maxRequests: 60, windowMs: 60_000, bufferCapacity: 10 },
  providers: {
    anthropic: { maxRequests: 30, windowMs: 60_000, bufferCapacity: 5 },
    openai:    { maxRequests: 200, windowMs: 60_000, bufferCapacity: 50 },
  },
  onRateLimited: (ctx, retryAfterMs) => {
    console.log(`Rate limited on ${ctx.provider}, retry after ${retryAfterMs}ms`);
  },
});

const proxy = createProxy({
  port: 4040,
  plugins: [rateLimiter, retry],
});
```

## Behavior Patterns

### 1. Same-Provider Retry (Default)

When a provider returns any HTTP failure response (status code >= 400) or a `rate_limit_error`, the retry plugin retries the request on the **same provider** with exponential backoff. This handles transient failures where waiting briefly allows the request to succeed.

```
Attempt 1: HTTP 500 → wait 500ms → Attempt 2: HTTP 429 → wait 1000ms → Attempt 3: success
```

### 2. Streaming Response Fallback

For streaming (SSE) responses, failure detection works on the buffered SSE body. The proxy detects `rate_limit_error` events in the stream and can trigger retry before the stream completes.

```
Stream: data: {...} → data: {"error": {"type": "rate_limit_error"}} → detect → retry
```

### 3. Additional Client-Side Fallback (Optional)

The proxy automatically handles cross-provider fallback for subsequent requests in the same session. For more complex scenarios (e.g., trying multiple fallback providers in sequence), you can implement additional client-side logic:

**Option A: Client-side fallback** — Client respects `x-contextio-failed` and `x-contextio-rate-limited` headers and tries the next provider:

```typescript
async function fetchWithFallback(url, body, providers) {
  for (const provider of providers) {
    const response = await fetch(`${provider.baseUrl}${url}`, {
      method: 'POST',
      headers: { ...headers, 'x-contextio-provider': provider.id },
      body: JSON.stringify(body),
    });

    const isRateLimited = response.headers.get('x-contextio-rate-limited') === 'true';
    if (isRateLimited || response.status === 429) {
      const retryAfter = response.headers.get('x-contextio-retry-after');
      console.log(`Rate limited on ${provider.id}, retry after ${retryAfter}ms`);
      continue; // Try next provider
    }

    if (response.ok) return response;
  }

  throw new Error('All providers rate limited or unavailable');
}
```

**Option B: Custom plugin** — Implement a proxy plugin that intercepts 429 responses and re-issues to a fallback provider:

```typescript
const fallbackPlugin = {
  name: 'fallback-provider',
  async onResponse(ctx) {
    if (ctx.status === 429 && ctx.provider === 'anthropic') {
      // Re-issue to OpenAI fallback
      ctx.provider = 'openai';
      ctx.apiFormat = 'chat-completions';
      // ... modify target URL and body as needed
    }
    return ctx;
  },
};
```

### 4. Rate Limit Headers

When rate limiting is detected, the proxy injects these headers into the response:

| Header | When Set | Example Value |
|--------|----------|---------------|
| `x-contextio-rate-limited` | Rate limit detected in response | `"true"` |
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

### New Response Headers

| Header | When Set | Example Value |
|--------|----------|---------------|
| `x-contextio-failed` | Primary provider returned failure (status >= 400) | `"true"` |
| `x-contextio-rate-limited` | Rate limit detected in response (HTTP 429 or provider-specific) | `"true"` |
| `x-contextio-retry-after` | Rate limit detected + Retry-After header present | `"30000"` (ms) |

These headers are added to both non-streaming (buffered) and streaming (buffered-for-retry) response paths in `forward.ts`.

## Examples

### Example 1: Primary + Secondary Provider Setup

Configure Anthropic as primary (stricter limits) and OpenAI as secondary (more generous limits). Clients implement fallback by respecting rate limit headers:

```bash
# Primary: Anthropic - stricter rate limits
CONTEXTIO_RATE_LIMIT_ANTHROPIC_MAX_REQUESTS=30
CONTEXTIO_RATE_LIMIT_ANTHROPIC_WINDOW_MS=60000
CONTEXTIO_RATE_LIMIT_ANTHROPIC_BUFFER=5

# Secondary: OpenAI - more generous limits
CONTEXTIO_RATE_LIMIT_OPENAI_MAX_REQUESTS=200
CONTEXTIO_RATE_LIMIT_OPENAI_WINDOW_MS=60000
CONTEXTIO_RATE_LIMIT_OPENAI_BUFFER=50

# Retry: 5 attempts for primary, 3 for secondary
CONTEXTIO_RETRY_PROVIDER_OVERRIDES='{
  "anthropic": { "maxAttempts": 5, "baseDelayMs": 1000 },
  "openai":    { "maxAttempts": 3, "baseDelayMs": 500 }
}'
```

**Behavior:**
1. Request goes to Anthropic (matched by path `/v1/messages` or header `anthropic-version`)
2. If Anthropic rate limits → retry up to 5 times with 1s base delay (same provider)
3. If all retries exhausted → return 429 with `x-contextio-rate-limited: true` to client
4. Client respects headers and retries on OpenAI if desired

### Example 2: Disabling Fallback (Same-Provider Only)

To only retry on the same provider without any fallback behavior:

```bash
# Disable rate limiter entirely (also disables retry)
CONTEXTIO_ENABLE_RATE_LIMITER=false

# Or set very high limits to effectively disable per-provider
CONTEXTIO_RATE_LIMIT_OPENAI_MAX_REQUESTS=10000
CONTEXTIO_RATE_LIMIT_OPENAI_WINDOW_MS=100
CONTEXTIO_RATE_LIMIT_OPENAI_BUFFER=0
```

### Example 3: Client-Side Fallback Handling

Client respects the new rate limit headers and implements its own fallback:

```typescript
async function fetchWithFallback(url, body, providers) {
  for (const provider of providers) {
    const response = await fetch(`${provider.baseUrl}${url}`, {
      method: 'POST',
      headers: { ...headers, 'x-contextio-provider': provider.id },
      body: JSON.stringify(body),
    });

    if (response.headers.get('x-contextio-rate-limited') === 'true' || response.status === 429) {
      const retryAfter = response.headers.get('x-contextio-retry-after');
      console.log(`Rate limited on ${provider.id}, retry after ${retryAfter}ms`);
      continue;
    }

    if (response.ok) return response;
  }

  throw new Error('All providers rate limited or unavailable');
}
```

### Example 4: Programmatic Rate Limit Detection

```typescript
import { detectRateLimit, isRateLimited } from '@contextio/core';

// Check a non-streaming response
const result = detectRateLimit({
  status: proxyRes.statusCode,
  headers: proxyRes.headers,
  body: respBody,
});

if (result.isRateLimited) {
  console.log(`Reason: ${result.reason}`);
  console.log(`Provider: ${result.provider ?? 'unknown'}`);
  if (result.retryAfter) {
    console.log(`Retry after: ${result.retryAfter}ms`);
  }
}

// Check a streaming response (SSE body)
const isStreamRateLimited = isRateLimited({
  status: 200,
  body: streamBody, // SSE text containing rate_limit_error
});
```

## Troubleshooting

### Scenario: All Requests Returning 429

**Symptoms:** Every request returns HTTP 429, retry doesn't help.

| Cause | Check | Fix |
|-------|-------|-----|
| All providers have tight limits | `CONTEXTIO_RATE_LIMIT_*_MAX_REQUESTS` | Increase limits or add buffer |
| Shared IP across providers | Upstream rate limits by IP | Contact providers for higher quotas |
| Retry storm | `CONTEXTIO_RETRY_MAX_ATTEMPTS` too high | Reduce to 2-3, add jitter |
| Buffer too small | `CONTEXTIO_RATE_LIMIT_*_BUFFER` | Increase to 10-50 for burst traffic |

### Scenario: Fallback Not Triggering on Non-429 Errors

**Symptoms:** Provider returns HTTP 500/502/503 but no retry/fallback occurs.

**Explanation:** The proxy now triggers fallback on **any** failure response (status >= 400), not just 429. If you're seeing failures without retries, check:

| Cause | Check | Fix |
|-------|-------|-----|
| Retry plugin not loaded | Server startup logs | Verify retry plugin is loaded |
| Status code not in retryable list | `CONTEXTIO_RETRY_RETRYABLE_STATUS_CODES` | Ensure 500, 502, 503 are included |
| Rate limiter disabled | `CONTEXTIO_ENABLE_RATE_LIMITER` | Set to `true` |

### Scenario: Retry Never Triggers on 429

**Symptoms:** Provider returns 429 but no retry attempt is made.

| Cause | Check | Fix |
|-------|-------|-----|
| Rate limiter disabled | `CONTEXTIO_ENABLE_RATE_LIMITER` | Set to `true` |
| 429 not in retryable codes | `CONTEXTIO_RETRY_RETRYABLE_STATUS_CODES` | Ensure `429` is included |
| Retry plugin not loaded | Server startup logs | Verify retry plugin is loaded |

### Scenario: Streaming Response Not Detected as Failed

**Symptoms:** SSE stream contains error but proxy doesn't detect it.

| Cause | Check | Fix |
|-------|-------|-----|
| Buffer overflow | Stream buffer exceeded 10MB | Increase `maxResponseBufferSize` |
| Non-JSON error format | Raw text detection | Keywords still matched in raw body |
| Rate limiter disabled | `CONTEXTIO_ENABLE_RATE_LIMITER` | Set to `true` |

### Scenario: High Latency from Retries

**Symptoms:** Requests take seconds due to retry backoff.

| Cause | Check | Fix |
|-------|-------|-----|
| High base delay | `CONTEXTIO_RETRY_BASE_DELAY_MS` | Reduce to 250-500ms |
| Too many attempts | `CONTEXTIO_RETRY_MAX_ATTEMPTS` | Reduce to 2-3 |
| No jitter | `CONTEXTIO_RETRY_JITTER_FACTOR` | Set to 0.1-0.2 to spread retries |

### Scenario: Cross-Provider Fallback Not Working

**Symptoms:** Primary provider fails, but request isn't retried on a different provider.

**Explanation:** Cross-provider fallback is **not automatically implemented** by the proxy. The retry plugin only retries on the same provider.

**Fix:** Implement client-side fallback (see Example 3) or a custom proxy plugin (see Option B in Cross-Provider Fallback).

### Scenario: Rate Limit Headers Not Present

**Symptoms:** `x-contextio-rate-limited` header missing from response.

| Cause | Check | Fix |
|-------|-------|-----|
| Response not buffered | Non-streaming responses only | Headers added to buffered path; streaming direct-passthrough may not include them |
| Rate limit not detected | Detection rules | Verify body contains rate limit keywords or status is 429 |

## Monitoring

### Web UI

Navigate to **Metrics → Rate Limiter** to view:
- Active buckets per (session, provider)
- Tokens remaining per bucket
- Upstream 429 counts per provider
- Queue depths

### Programmatic Metrics

```typescript
const rateLimiter = createRateLimiterPlugin({
  onRateLimited: (ctx, retryAfterMs) => {
    metrics.increment('rate_limited', { provider: ctx.provider });
    metrics.histogram('retry_after_ms', retryAfterMs);
  },
});

const retry = createRetryPlugin({
  onRetryExhausted: (error, request) => {
    metrics.increment('retry_exhausted', { provider: request.provider });
  },
});
```

### Log Output

```
[RATE-LIMIT] Anthropic bucket exhausted, retry after 45000ms
[RETRY] Attempt 1/3 after 523ms: HTTP 429 (anthropic)
[RETRY] Attempt 2/3 after 1045ms: HTTP 429 (anthropic)
[RETRY] Attempt 3/3 after 2090ms: HTTP 429 (anthropic)
[RETRY] All retries exhausted for anthropic
```

## Disabling Fallback

To disable rate limiting and retry entirely:

```bash
CONTEXTIO_ENABLE_RATE_LIMITER=false
```

To disable per-provider (set effectively unlimited):

```bash
CONTEXTIO_RATE_LIMIT_OPENAI_MAX_REQUESTS=10000
CONTEXTIO_RATE_LIMIT_OPENAI_WINDOW_MS=100
CONTEXTIO_RATE_LIMIT_OPENAI_BUFFER=0
```

## Related Documentation

- [Rate Limiting](/features/rate-limiting) — Token bucket algorithm and configuration
- [Retry Plugin](/configuration/retry-plugin) — Exponential backoff and streaming error detection
- [NVIDIA Worker Retry](/features/nvidia-retry) — Provider-specific retry for ResourceExhausted
- [Provider Configuration](/api/providers) — Provider priority, base URLs, and API keys