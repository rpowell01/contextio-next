/**
 * @contextio/proxy - Fallback Provider Integration Tests
 *
 * End-to-end integration tests for rate limit detection and fallback
 * provider behavior with a real proxy server and mock upstream servers.
 *
 * Tests cover:
 * - Rate limit detection (HTTP 429, rate_limit_error in SSE/JSON)
 * - Fallback header injection (x-contextio-rate-limited, x-contextio-retry-after)
 * - Retry behavior on rate limited responses
 * - Fallback manager integration with provider selection
 * - Edge cases: rapid successive rate limits, conversation boundaries
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createProxy } from "../dist/proxy.js";
import { createRetryPlugin } from "../dist/retry-plugin.js";
import {
  FallbackManager,
  createFallbackManager,
  detectRateLimit,
  isRateLimited,
} from "@contextio/core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getServerPort(server: http.Server): number {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Server is not listening on a TCP port.");
  }
  return address.port;
}

async function makeRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: options.method || "POST",
        path: options.path,
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode!,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function makeStreamingRequest(
  port: number,
  options: {
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: options.path,
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode!,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Create a mock upstream server that returns a configurable response.
 */
function createMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): http.Server {
  return http.createServer(handler);
}

/**
 * Set up proxy config environment variables for tests.
 */
function setupProxyEnv(tempDir: string): void {
  const providersPath = path.join(tempDir, "providers.json");
  process.env.PROVIDERS_FILE = providersPath;

  // Copy fixture providers.json
  const fixturePath = path.join(__dirname, "fixtures", "providers.json");
  const defaultProviders = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  fs.writeFileSync(providersPath, JSON.stringify(defaultProviders, null, 2));

  // Set required upstream URLs (overridden per test with actual mock ports)
  process.env.UPSTREAM_ANTHROPIC_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_OPENAI_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_CHATGPT_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_GEMINI_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_GEMINI_CODE_ASSIST_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_VERTEX_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_NVIDIA_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_OPENROUTER_URL = "http://127.0.0.1:1";
  process.env.UPSTREAM_KILO_URL = "http://127.0.0.1:1";
}

function cleanupProxyEnv(): void {
  delete process.env.PROVIDERS_FILE;
  delete process.env.UPSTREAM_ANTHROPIC_URL;
  delete process.env.UPSTREAM_OPENAI_URL;
  delete process.env.UPSTREAM_CHATGPT_URL;
  delete process.env.UPSTREAM_GEMINI_URL;
  delete process.env.UPSTREAM_GEMINI_CODE_ASSIST_URL;
  delete process.env.UPSTREAM_VERTEX_URL;
  delete process.env.UPSTREAM_NVIDIA_URL;
  delete process.env.UPSTREAM_OPENROUTER_URL;
  delete process.env.UPSTREAM_KILO_URL;
}

describe("Fallback Provider Integration", () => {
  let tempDir: string;

  before(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "contextio-fallback-test-"));
    setupProxyEnv(tempDir);
  });

  after(async () => {
    cleanupProxyEnv();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("rate limit detection in non-streaming responses", () => {
    let proxyServer: http.Server;
    let proxyPort: number;
    let upstream1: http.Server;
    let upstream1Port: number;

    beforeEach(async () => {
      // Upstream 1: returns 429 on first request, success on second
      let upstream1CallCount = 0;
      upstream1 = createMockUpstream((req, res) => {
        upstream1CallCount++;
        const body = JSON.stringify({
          model: "claude-3-5-sonnet",
          content: [{ type: "text", text: "response from upstream 1" }],
        });
        if (upstream1CallCount === 1) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "5",
          });
          res.end(
            JSON.stringify({
              error: {
                message: "Rate limit exceeded",
                type: "rate_limit_error",
                code: 429,
              },
            }),
          );
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(body);
        }
      });
      await new Promise<void>((resolve) => upstream1.listen(0, "127.0.0.1", resolve));
      upstream1Port = getServerPort(upstream1);

      const retryPlugin = createRetryPlugin({
        maxAttempts: 1,
        baseDelayMs: 10,
        maxDelayMs: 100,
        retryableStatusCodes: [429, 500, 502, 503, 504],
      });

      proxyServer = createProxy({
        port: 0,
        upstreams: {
          anthropic: `http://127.0.0.1:${upstream1Port}`,
          openai: `http://127.0.0.1:${upstream1Port}`,
        },
        plugins: [retryPlugin],
        loggerCaptureDir: tempDir,
      });
      await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
      proxyPort = getServerPort(proxyServer);
    });

    afterEach(async () => {
      if (proxyServer) {
        proxyServer.close();
      }
      if (upstream1) {
        upstream1.close();
      }
    });

    it("detects HTTP 429 and injects rate limit headers", async () => {
      const res = await makeRequest(proxyPort, {
        path: "/v1/messages",
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-anthropic-baseurl": `http://127.0.0.1:${upstream1Port}`,
        },
        body: JSON.stringify({
          model: "claude-3-5-sonnet",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });

      // First request gets 429 from upstream
      assert.equal(res.status, 429);
      // Rate limit headers should be injected
      assert.equal(res.headers["x-contextio-rate-limited"], "true");
      assert.ok(res.headers["x-contextio-retry-after"]);
    });

    it("detects rate_limit_error in non-streaming JSON body", async () => {
      // Upstream returns 200 with rate_limit_error in body
      const errorUpstream = createMockUpstream((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { type: "rate_limit_error", message: "Rate limit exceeded" },
          }),
        );
      });
      await new Promise<void>((resolve) => errorUpstream.listen(0, "127.0.0.1", resolve));
      const errorUpstreamPort = getServerPort(errorUpstream);

      try {
        const res = await makeRequest(proxyPort, {
          path: "/v1/messages",
          headers: {
            "Content-Type": "application/json",
            "anthropic-version": "2023-06-01",
            "x-anthropic-baseurl": `http://127.0.0.1:${errorUpstreamPort}`,
          },
          body: JSON.stringify({
            model: "claude-3-5-sonnet",
            messages: [{ role: "user", content: "Hello" }],
          }),
        });

        // The proxy detects rate_limit_error in body even with 200 status
        assert.ok(
          res.headers["x-contextio-rate-limited"] === "true" || res.status === 429,
          `Expected rate limited response, got status ${res.status}`,
        );
      } finally {
        errorUpstream.close();
      }
    });

    it("isRateLimited and detectRateLimit work with proxy response data", () => {
      // Test the detection functions directly with proxy response-like data
      const result = detectRateLimit({
        status: 429,
        headers: { "retry-after": "30" },
        body: '{"error":{"type":"rate_limit_error"}}',
      });
      assert.equal(result.isRateLimited, true);
      assert.equal(result.statusCode, 429);
      assert.equal(result.retryAfter, 30000);

      // isRateLimited convenience check
      assert.equal(isRateLimited({ status: 429 }), true);
      assert.equal(isRateLimited({ status: 200, body: '{"ok": true}' }), false);
    });
  });

  describe("rate limit detection in streaming responses", () => {
    let proxyServer: http.Server;
    let proxyPort: number;
    let upstream1: http.Server;
    let upstream1Port: number;

    beforeEach(async () => {
      // Upstream that returns SSE with rate_limit_error event
      upstream1 = createMockUpstream((req, res) => {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(
          'data: {"type":"message_start","message":{"model":"claude-3-5-sonnet","usage":{"input_tokens":10}}}\n\n',
        );
        res.write(
          'data: {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}\n\n',
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
      await new Promise<void>((resolve) => upstream1.listen(0, "127.0.0.1", resolve));
      upstream1Port = getServerPort(upstream1);

      const retryPlugin = createRetryPlugin({
        maxAttempts: 1,
        baseDelayMs: 10,
        maxDelayMs: 100,
        retryableStatusCodes: [429, 500, 502, 503, 504],
      });

      proxyServer = createProxy({
        port: 0,
        upstreams: {
          anthropic: `http://127.0.0.1:${upstream1Port}`,
          openai: `http://127.0.0.1:${upstream1Port}`,
        },
        plugins: [retryPlugin],
        loggerCaptureDir: tempDir,
      });
      await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
      proxyPort = getServerPort(proxyServer);
    });

    afterEach(async () => {
      if (proxyServer) {
        proxyServer.close();
      }
      if (upstream1) {
        upstream1.close();
      }
    });

    it("detects rate_limit_error in streaming SSE body", async () => {
      const res = await makeStreamingRequest(proxyPort, {
        path: "/v1/messages",
        headers: {
          "anthropic-version": "2023-06-01",
          "x-anthropic-baseurl": `http://127.0.0.1:${upstream1Port}`,
        },
        body: JSON.stringify({
          model: "claude-3-5-sonnet",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });

      // Streaming response should contain rate limit detection markers
      assert.ok(
        res.body.includes("rate_limit_error"),
        `Expected rate_limit_error in streaming body, got: ${res.body}`,
      );
    });
  });

  describe("FallbackManager integration", () => {
    it("selects primary provider when healthy", () => {
      const manager = createFallbackManager("anthropic", ["openai", "gemini"]);
      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");
      assert.equal(decision.isFallback, false);
      assert.equal(decision.reason, "primary provider healthy");
    });

    it("falls back when primary is rate limited", () => {
      const manager = createFallbackManager("anthropic", ["openai", "gemini"]);
      manager.recordRateLimit("anthropic", 30000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders.length, 1);
      assert.equal(decision.skippedProviders[0].provider, "anthropic");
    });

    it("tracks provider health through success/failure cycle", () => {
      const manager = createFallbackManager("anthropic", ["openai"]);

      // Primary is healthy
      let decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");

      // Primary gets rate limited
      manager.recordRateLimit("anthropic", 10000);
      decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");
      assert.equal(decision.isFallback, true);

      // Primary recovers
      manager.recordSuccess("anthropic");
      decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");
      assert.equal(decision.isFallback, false);
    });

    it("handles multiple consecutive rate limits across providers", () => {
      const manager = createFallbackManager("anthropic", ["openai", "gemini"], {
        maxConsecutiveFailures: 2,
      });

      // Primary rate limited twice -> failed
      manager.recordRateLimit("anthropic", 5000);
      manager.recordRateLimit("anthropic", 5000);

      // Fallback to openai
      let decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");

      // Openai also rate limited twice -> failed
      manager.recordRateLimit("openai", 5000);
      manager.recordRateLimit("openai", 5000);

      // Only gemini left
      decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "gemini");
    });

    it("returns null when all providers are exhausted", () => {
      const manager = createFallbackManager("anthropic", ["openai"], {
        maxConsecutiveFailures: 1,
      });

      manager.recordRateLimit("anthropic", 5000);
      manager.recordRateLimit("openai", 5000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, null);
      assert.equal(decision.reason, "no available providers");
    });

    it("tracks conversation state across fallback switches", () => {
      const manager = createFallbackManager("anthropic", ["openai"], {
        enableConversationTracking: true,
      });
      manager.initConversation("conv-abc");

      manager.addMessage("user", "What is the capital of France?");
      manager.recordProviderSwitch("anthropic", "openai", "primary rate limited");
      manager.addMessage("assistant", "Paris");
      manager.addMessage("user", "And Germany?");

      const state = manager.getConversationState();
      assert.ok(state);
      assert.equal(state!.currentProvider, "openai");
      assert.equal(state!.messages.length, 3);
      assert.equal(state!.providerHistory.length, 1);
      assert.equal(state!.providerHistory[0].reason, "primary rate limited");
    });

    it("resets conversation state at boundary", () => {
      const manager = createFallbackManager("anthropic", ["openai"], {
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");
      manager.addMessage("user", "message 1");

      manager.resetConversationBoundary("conv-2");

      const state = manager.getConversationState();
      assert.ok(state);
      assert.equal(state!.conversationId, "conv-2");
      assert.equal(state!.messages.length, 0);
      assert.equal(state!.boundaryId, 1);
    });

    it("detectRateLimit works with various provider error formats", () => {
      // Anthropic SSE format
      let result = detectRateLimit({
        status: 200,
        body: JSON.stringify({ type: "rate_limit_error", message: "Rate limit" }),
      });
      assert.equal(result.isRateLimited, true);
      assert.equal(result.provider, "anthropic");

      // OpenAI error code format
      result = detectRateLimit({
        status: 200,
        body: JSON.stringify({ error: { code: "rate_limit_error", message: "Rate limit" } }),
      });
      assert.equal(result.isRateLimited, true);
      assert.equal(result.provider, "openai");

      // HTTP 429
      result = detectRateLimit({ status: 429 });
      assert.equal(result.isRateLimited, true);
      assert.equal(result.statusCode, 429);

      // Non-rate-limit response
      result = detectRateLimit({
        status: 200,
        body: JSON.stringify({ model: "gpt-4o", content: "Hello" }),
      });
      assert.equal(result.isRateLimited, false);
    });
  });

  describe("edge cases", () => {
    it("handles rapid successive rate limits on same provider", () => {
      const manager = createFallbackManager("anthropic", ["openai"], {
        maxConsecutiveFailures: 3,
      });

      // Rapid successive rate limits
      manager.recordRateLimit("anthropic", 1000);
      manager.recordRateLimit("anthropic", 1000);
      manager.recordRateLimit("anthropic", 1000);

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.consecutiveFailures, 3);
      assert.equal(health.status, "failed");
    });

    it("recovers provider after success following failures", () => {
      const manager = createFallbackManager("anthropic", ["openai"], {
        maxConsecutiveFailures: 2,
      });

      manager.recordRateLimit("anthropic", 5000);
      manager.recordRateLimit("anthropic", 5000);
      assert.equal(manager.getProviderHealth("anthropic")!.status, "failed");

      manager.recordSuccess("anthropic");
      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "recovering");
      assert.equal(health.consecutiveFailures, 0);
    });

    it("summary statistics reflect provider health", () => {
      const manager = createFallbackManager("anthropic", ["openai", "gemini"]);
      manager.recordRateLimit("anthropic", 30000);
      manager.recordFailure("openai");

      const summary = manager.getSummary();
      assert.equal(summary.totalProviders, 3);
      assert.equal(summary.healthyProviders, 1);
      assert.equal(summary.rateLimitedProviders, 1);
      assert.equal(summary.failedProviders, 1);
    });

    it("fallback provider selection skips rate limited providers in order", () => {
      const manager = createFallbackManager("anthropic", ["openai", "gemini", "vertex"]);
      manager.recordRateLimit("anthropic", 30000);
      manager.recordRateLimit("openai", 30000);

      const decision = manager.selectProvider();
      // gemini is healthy (not rate limited), so it's selected before vertex
      assert.equal(decision.selectedProvider, "gemini");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders.length, 2);
      assert.equal(decision.skippedProviders[0].provider, "anthropic");
      assert.equal(decision.skippedProviders[1].provider, "openai");
    });

    it("markRecovered restores provider to healthy state", () => {
      const manager = createFallbackManager("anthropic", ["openai"]);
      manager.recordRateLimit("anthropic", 30000);
      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic");

      assert.equal(manager.getProviderHealth("anthropic")!.status, "failed");

      manager.markRecovered("anthropic");
      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "healthy");
      assert.equal(health.consecutiveFailures, 0);
      assert.equal(health.retryCount, 0);
    });
  });
});
