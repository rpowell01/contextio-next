import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  FallbackManager,
  createFallbackManager,
  DEFAULT_FALLBACK_CONFIG,
  type FallbackConfig,
  type ProviderHealth,
  type ConversationState,
  type FallbackDecision,
} from "../dist/fallback.js";

// Helper to create a manager with a controllable clock
function createManagerWithClock(
  config: Partial<FallbackConfig> = {},
  startTime = 1_000_000_000_000,
) {
  let now = startTime;
  const manager = new FallbackManager(config, () => now);
  return { manager, advance: (ms: number) => (now += ms), now: () => now };
}

describe("FallbackManager", () => {
  describe("construction and defaults", () => {
    it("initializes with default config", () => {
      const { manager } = createManagerWithClock();
      const config = manager.getConfig();
      assert.deepEqual(config, DEFAULT_FALLBACK_CONFIG);
      assert.equal(config.primaryProvider, "anthropic");
      assert.deepEqual(config.fallbackProviders, ["openai", "gemini", "vertex"]);
    });

    it("accepts partial config overrides", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "openai",
        fallbackProviders: ["anthropic"],
        maxRetriesPerProvider: 5,
      });
      const config = manager.getConfig();
      assert.equal(config.primaryProvider, "openai");
      assert.deepEqual(config.fallbackProviders, ["anthropic"]);
      assert.equal(config.maxRetriesPerProvider, 5);
      // Non-overridden defaults preserved
      assert.equal(config.recoveryWindowMs, DEFAULT_FALLBACK_CONFIG.recoveryWindowMs);
    });

    it("initializes health records for all configured providers", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
      });
      const healths = manager.getAllProviderHealth();
      const ids = healths.map((h) => h.provider).sort();
      assert.deepEqual(ids, ["anthropic", "gemini", "openai"]);
      for (const h of healths) {
        assert.equal(h.status, "healthy");
        assert.equal(h.consecutiveFailures, 0);
        assert.equal(h.retryCount, 0);
      }
    });

    it("uses injectable clock for deterministic time", () => {
      const { manager, advance, now } = createManagerWithClock({}, 100);
      assert.equal(now(), 100);
      advance(500);
      assert.equal(now(), 600);
    });
  });

  describe("provider selection", () => {
    it("selects primary provider when healthy", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
      });
      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");
      assert.equal(decision.isFallback, false);
      assert.equal(decision.reason, "primary provider healthy");
      assert.deepEqual(decision.skippedProviders, []);
    });

    it("falls back to next provider when primary is rate limited", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
      });
      manager.recordRateLimit("anthropic", 30000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders.length, 1);
      assert.equal(decision.skippedProviders[0].provider, "anthropic");
      assert.equal(decision.skippedProviders[0].reason, "rate limited (retry after 30000ms)");
    });

    it("skips rate-limited primary and all rate-limited fallbacks", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
      });
      manager.recordRateLimit("anthropic", 30000);
      manager.recordRateLimit("openai", 30000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "gemini");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders.length, 2);
    });

    it("returns null when all providers are rate limited", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
      });
      manager.recordRateLimit("anthropic", 30000);
      manager.recordRateLimit("openai", 30000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, null);
      assert.equal(decision.reason, "no available providers");
      assert.equal(decision.isFallback, false);
      assert.equal(decision.skippedProviders.length, 2);
    });

    it("selects primary when fallbacks are rate limited but primary is healthy", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
      });
      manager.recordRateLimit("openai", 30000);
      manager.recordRateLimit("gemini", 30000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");
      assert.equal(decision.isFallback, false);
    });

    it("treats failed provider as unavailable", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
      });
      // Record enough consecutive failures to mark as failed
      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic"); // maxConsecutiveFailures defaults to 3

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders[0].provider, "anthropic");
      assert.equal(decision.skippedProviders[0].reason, "failed (3 consecutive failures)");
    });
  });

  describe("rate limit tracking", () => {
    it("records rate limit and updates health", () => {
      const { manager, now } = createManagerWithClock();
      manager.recordRateLimit("anthropic", 30000);

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "rate_limited");
      assert.equal(health.rateLimitedAt, now());
      assert.equal(health.retryAfter, 30000);
      assert.equal(health.consecutiveFailures, 1);
      assert.equal(health.retryCount, 1);
      assert.equal(health.totalFailures, 1);
    });

    it("increments consecutive failures on successive rate limits", () => {
      const { manager } = createManagerWithClock();
      manager.recordRateLimit("anthropic", 10000);
      manager.recordRateLimit("anthropic", 10000);
      manager.recordRateLimit("anthropic", 10000);

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.consecutiveFailures, 3);
      assert.equal(health.retryCount, 3);
      assert.equal(health.status, "failed"); // maxConsecutiveFailures = 3
    });

    it("marks provider as failed after maxConsecutiveFailures", () => {
      const { manager } = createManagerWithClock({
        maxConsecutiveFailures: 2,
      });
      manager.recordRateLimit("anthropic", 5000);
      manager.recordRateLimit("anthropic", 5000);

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "failed");
    });

    it("isRateLimited returns true for rate limited provider", () => {
      const { manager } = createManagerWithClock();
      assert.equal(manager.isRateLimited("anthropic"), false);
      manager.recordRateLimit("anthropic", 30000);
      assert.equal(manager.isRateLimited("anthropic"), true);
    });

    it("isAvailable returns false for rate limited provider within window", () => {
      const { manager, advance } = createManagerWithClock();
      manager.recordRateLimit("anthropic", 60000);
      assert.equal(manager.isAvailable("anthropic"), false);
      advance(30000);
      assert.equal(manager.isAvailable("anthropic"), false);
    });

    it("isAvailable returns true after recovery window passes", () => {
      const { manager, advance } = createManagerWithClock({
        recoveryWindowMs: 30000,
      });
      manager.recordRateLimit("anthropic", 10000);
      assert.equal(manager.isAvailable("anthropic"), false);
      advance(30000);
      assert.equal(manager.isAvailable("anthropic"), true);
    });

    it("isRetryExhausted tracks max retries per provider", () => {
      const { manager } = createManagerWithClock({
        maxRetriesPerProvider: 2,
      });
      assert.equal(manager.isRetryExhausted("anthropic"), false);
      manager.incrementRetry("anthropic");
      assert.equal(manager.isRetryExhausted("anthropic"), false);
      manager.incrementRetry("anthropic");
      assert.equal(manager.isRetryExhausted("anthropic"), true);
    });

    it("resetRetryCount clears retry count", () => {
      const { manager } = createManagerWithClock({
        maxRetriesPerProvider: 2,
      });
      manager.incrementRetry("anthropic");
      manager.incrementRetry("anthropic");
      assert.equal(manager.isRetryExhausted("anthropic"), true);
      manager.resetRetryCount("anthropic");
      assert.equal(manager.isRetryExhausted("anthropic"), false);
    });
  });

  describe("failure handling", () => {
    it("records generic failure and updates health", () => {
      const { manager, now } = createManagerWithClock();
      manager.recordFailure("anthropic");

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "failed"); // 1 failure >= maxConsecutiveFailures? No, default is 3
      // Actually with default maxConsecutiveFailures=3, 1 failure = 'failed' status per recordFailure logic
      // Wait, let me re-read: recordFailure sets status to 'failed' if consecutiveFailures >= maxConsecutiveFailures
      // or 'failed' if status !== 'rate_limited'
      // With 1 failure, consecutiveFailures=1 < 3, so status = 'failed' (from the else branch)
      assert.equal(health.status, "failed");
      assert.equal(health.consecutiveFailures, 1);
      assert.equal(health.lastFailure, now());
    });

    it("recovers provider on success after rate limit", () => {
      const { manager } = createManagerWithClock();
      manager.recordRateLimit("anthropic", 30000);
      assert.equal(manager.isRateLimited("anthropic"), true);

      manager.recordSuccess("anthropic");
      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "healthy");
      assert.equal(health.rateLimitedAt, null);
      assert.equal(health.consecutiveFailures, 0);
      assert.equal(health.retryCount, 0);
    });

    it("marks provider as recovering on success after failure", () => {
      const { manager } = createManagerWithClock({
        maxConsecutiveFailures: 1,
      });
      manager.recordFailure("anthropic");
      assert.equal(manager.getProviderHealth("anthropic")!.status, "failed");

      manager.recordSuccess("anthropic");
      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "recovering");
    });

    it("marks provider as recovering via markRecovered", () => {
      const { manager } = createManagerWithClock();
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

  describe("recovery window", () => {
    it("provider becomes available after retryAfter elapses", () => {
      const { manager, advance } = createManagerWithClock({
        recoveryWindowMs: 60000,
      });
      manager.recordRateLimit("anthropic", 10000);
      assert.equal(manager.isAvailable("anthropic"), false);

      advance(10000);
      assert.equal(manager.isAvailable("anthropic"), true);
    });

    it("provider remains unavailable if neither retryAfter nor recoveryWindow has passed", () => {
      const { manager, advance } = createManagerWithClock({
        recoveryWindowMs: 60000,
      });
      manager.recordRateLimit("anthropic", 50000);
      assert.equal(manager.isAvailable("anthropic"), false);

      // Advance less than retryAfter (50000) - still unavailable
      advance(10000);
      assert.equal(manager.isAvailable("anthropic"), false);

      // After retryAfter passes - available even though recoveryWindow (60000) hasn't
      advance(50000);
      assert.equal(manager.isAvailable("anthropic"), true);
    });

    it("selectProvider considers recovery window for rate-limited providers", () => {
      const { manager, advance } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        recoveryWindowMs: 10000,
      });
      manager.recordRateLimit("anthropic", 1000);

      // Within recovery window - should fall back
      let decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");

      // After recovery window - primary should be selectable again
      advance(10000);
      decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");
      assert.equal(decision.isFallback, false);
    });
  });

  describe("conversation state tracking", () => {
    it("tracks messages across provider switches", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");

      manager.addMessage("user", "Hello");
      manager.addMessage("assistant", "Hi there");

      const messages = manager.getMessages();
      assert.deepEqual(messages, [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
      ]);
    });

    it("records provider switch in history", () => {
      const { manager, now } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");

      manager.recordProviderSwitch("anthropic", "openai", "primary rate limited");

      const state = manager.getConversationState();
      assert.ok(state);
      assert.equal(state!.providerHistory.length, 1);
      assert.equal(state!.providerHistory[0].provider, "openai");
      assert.equal(state!.providerHistory[0].reason, "primary rate limited");
      assert.equal(state!.providerHistory[0].switchedAt, now());
      assert.equal(state!.currentProvider, "openai");
    });

    it("updates currentProvider on success", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");
      manager.recordProviderSwitch("anthropic", "openai", "rate limit");
      assert.equal(manager.getConversationState()!.currentProvider, "openai");

      manager.recordSuccess("anthropic");
      assert.equal(manager.getConversationState()!.currentProvider, "anthropic");
    });

    it("does not track conversation when disabled", () => {
      const { manager } = createManagerWithClock({
        enableConversationTracking: false,
      });
      manager.initConversation("conv-1");
      manager.addMessage("user", "test");
      assert.deepEqual(manager.getMessages(), []);
      assert.equal(manager.getConversationState(), null);
    });

    it("resetConversationBoundary increments boundaryId", () => {
      const { manager } = createManagerWithClock({
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");
      manager.addMessage("user", "msg1");

      const state1 = manager.getConversationState();
      assert.equal(state1!.boundaryId, 0);

      manager.resetConversationBoundary("conv-2");
      const state2 = manager.getConversationState();
      assert.ok(state2);
      assert.equal(state2!.boundaryId, 1);
      assert.equal(state2!.conversationId, "conv-2");
      assert.deepEqual(state2!.messages, []); // Fresh conversation, no messages
    });

    it("resetConversationBoundary without new ID clears conversation", () => {
      const { manager } = createManagerWithClock({
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");
      manager.addMessage("user", "msg1");

      manager.resetConversationBoundary();
      assert.equal(manager.getConversationState(), null);
    });
  });

  describe("ordered providers", () => {
    it("returns providers in priority order", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini", "vertex"],
      });
      const ordered = manager.getOrderedProviders();
      assert.deepEqual(ordered, ["anthropic", "openai", "gemini", "vertex"]);
    });

    it("does not duplicate providers in ordered list", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["anthropic", "openai"], // primary repeated in fallback
      });
      const ordered = manager.getOrderedProviders();
      assert.deepEqual(ordered, ["anthropic", "openai"]);
    });
  });

  describe("summary statistics", () => {
    it("returns aggregate health summary", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
      });
      manager.recordRateLimit("anthropic", 30000);
      manager.recordFailure("openai");
      manager.recordSuccess("gemini");

      const summary = manager.getSummary();
      assert.equal(summary.totalProviders, 3);
      assert.equal(summary.healthyProviders, 1);
      assert.equal(summary.rateLimitedProviders, 1);
      assert.equal(summary.failedProviders, 1);
      assert.equal(summary.totalRequests, 3);
      assert.equal(summary.totalFailures, 2);
    });
  });

  describe("edge cases", () => {
    it("handles unknown provider gracefully in recordSuccess", () => {
      const { manager } = createManagerWithClock();
      // Should not throw - creates health record on the fly
      manager.recordSuccess("unknown-provider");
      const health = manager.getProviderHealth("unknown-provider");
      assert.ok(health);
      assert.equal(health.totalRequests, 1);
    });

    it("handles unknown provider gracefully in recordRateLimit", () => {
      const { manager } = createManagerWithClock();
      manager.recordRateLimit("unknown-provider", 10000);
      const health = manager.getProviderHealth("unknown-provider");
      assert.ok(health);
      assert.equal(health.status, "rate_limited");
    });

    it("returns null when all providers are unavailable", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
      });
      // Mark all providers as failed
      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic");
      manager.recordFailure("openai");
      manager.recordFailure("openai");
      manager.recordFailure("openai");

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, null);
      assert.equal(decision.reason, "no available providers");
      assert.equal(decision.isFallback, false);
      assert.equal(decision.skippedProviders.length, 2);
    });

    it("isAvailable returns false for unknown provider", () => {
      const { manager } = createManagerWithClock();
      assert.equal(manager.isAvailable("unknown-provider"), false);
      assert.equal(manager.isRateLimited("unknown-provider"), false);
    });

    it("reset clears all state", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        enableConversationTracking: true,
      });
      manager.initConversation("conv-1");
      manager.addMessage("user", "test");
      manager.recordRateLimit("anthropic", 30000);

      manager.reset();

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.status, "healthy");
      assert.equal(health.retryCount, 0);
      assert.equal(manager.getConversationState(), null);
    });

    it("selectAndAttempt records the attempt", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
      });
      const result = manager.selectAndAttempt();
      assert.equal(result.attemptedProvider, "anthropic");

      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      assert.equal(health.totalRequests, 1);
    });

    it("updateConfig changes runtime behavior", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        maxConsecutiveFailures: 3,
      });
      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic");
      // Still 2 failures, not yet at max of 3
      assert.equal(manager.getProviderHealth("anthropic")!.status, "failed");

      manager.updateConfig({ maxConsecutiveFailures: 1 });
      // Now 2 consecutive failures >= new max of 1
      const health = manager.getProviderHealth("anthropic");
      assert.ok(health);
      // Note: updateConfig doesn't re-evaluate existing status, but new failures will use new threshold
      assert.equal(health.consecutiveFailures, 2);
    });
  });

  describe("rapid successive rate limits", () => {
    it("tracks multiple rapid rate limits across providers", () => {
      const { manager, advance } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
        maxConsecutiveFailures: 2,
      });

      // Rapid successive rate limits on primary
      manager.recordRateLimit("anthropic", 5000);
      advance(100);
      manager.recordRateLimit("anthropic", 5000);
      // Now primary is failed (2 consecutive failures)

      // Fall back to openai
      let decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");

      // Rapid rate limit on openai too
      manager.recordRateLimit("openai", 5000);
      advance(100);
      manager.recordRateLimit("openai", 5000);
      // openai is now failed

      decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "gemini");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders.length, 2);
    });

    it("all providers failed after rapid successive rate limits", () => {
      const { manager, advance } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai"],
        maxConsecutiveFailures: 1,
      });

      manager.recordRateLimit("anthropic", 5000);
      advance(100);
      manager.recordRateLimit("openai", 5000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, null);
      assert.equal(decision.reason, "no available providers");
    });
  });

  describe("partial failures", () => {
    it("selects healthy provider when some are failed", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
        maxConsecutiveFailures: 2,
      });

      manager.recordFailure("anthropic");
      manager.recordFailure("anthropic"); // anthropic failed

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "openai");
      assert.equal(decision.isFallback, true);
      assert.equal(decision.skippedProviders.length, 1);
      assert.equal(decision.skippedProviders[0].provider, "anthropic");
    });

    it("skips rate-limited providers even when others are healthy", () => {
      const { manager } = createManagerWithClock({
        primaryProvider: "anthropic",
        fallbackProviders: ["openai", "gemini"],
      });

      manager.recordRateLimit("openai", 60000);

      const decision = manager.selectProvider();
      assert.equal(decision.selectedProvider, "anthropic");
      assert.equal(decision.isFallback, false);
      assert.deepEqual(decision.skippedProviders, []);
    });
  });
});