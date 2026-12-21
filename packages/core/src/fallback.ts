/**
 * Fallback provider selection and health tracking.
 *
 * Tracks provider health (rate limited, failed, healthy), selects the best
 * available provider from a priority-ordered list, and manages conversation
 * state across provider switches. Used to implement cross-provider fallback
 * when a primary provider is rate limited or unavailable.
 *
 * This module is provider-agnostic and does not perform HTTP requests itself.
 * It is designed to be used by proxy plugins (e.g., retry plugin) or client
 * code to decide which provider to send a request to.
 */

export type ProviderHealthStatus = 'healthy' | 'rate_limited' | 'failed' | 'recovering';

/**
 * Health record for a single provider.
 */
export interface ProviderHealth {
  /** Provider identifier. */
  provider: string;
  /** Current health status. */
  status: ProviderHealthStatus;
  /** Timestamp when rate limited (null if not currently rate limited). */
  rateLimitedAt: number | null;
  /** Retry-After delay in milliseconds, if advertised by the server. */
  retryAfter: number | null;
  /** Number of retry attempts made on this provider. */
  retryCount: number;
  /** Number of consecutive failures (rate limit or error). */
  consecutiveFailures: number;
  /** Timestamp of last failure. */
  lastFailure: number | null;
  /** Timestamp of last successful request. */
  lastSuccess: number | null;
  /** Total requests made to this provider. */
  totalRequests: number;
  /** Total failed requests. */
  totalFailures: number;
}

/**
 * A single message in a conversation, used for cross-provider continuity.
 */
export interface ConversationMessage {
  role: string;
  content: string;
}

/**
 * Record of a provider switch in conversation history.
 */
export interface ProviderSwitchRecord {
  provider: string;
  switchedAt: number;
  reason: string;
}

/**
 * Conversation state tracked across provider switches.
 */
export interface ConversationState {
  /** Unique conversation identifier. */
  conversationId: string;
  /** Messages accumulated across all providers in this conversation. */
  messages: ConversationMessage[];
  /** Provider currently handling the conversation. */
  currentProvider: string | null;
  /** History of provider switches. */
  providerHistory: ProviderSwitchRecord[];
  /** Boundary counter, incremented on each conversation boundary reset. */
  boundaryId: number;
}

/**
 * Configuration for the fallback manager.
 */
export interface FallbackConfig {
  /** Primary (preferred) provider. */
  primaryProvider: string;
  /** Ordered list of fallback providers (tried after primary). */
  fallbackProviders: string[];
  /** Maximum retry attempts per provider before marking as failed. */
  maxRetriesPerProvider: number;
  /** Window in milliseconds after which a rate-limited provider may recover. */
  recoveryWindowMs: number;
  /** Maximum consecutive failures before a provider is marked failed. */
  maxConsecutiveFailures: number;
  /** Whether to track conversation state across provider switches. */
  enableConversationTracking: boolean;
}

/**
 * Result of a provider selection decision.
 */
export interface FallbackDecision {
  /** Selected provider, or null if none available. */
  selectedProvider: string | null;
  /** Human-readable reason for the selection. */
  reason: string;
  /** Whether a fallback provider was selected instead of primary. */
  isFallback: boolean;
  /** Providers that were skipped and why. */
  skippedProviders: Array<{ provider: string; reason: string }>;
}

/**
 * Default fallback configuration.
 */
export const DEFAULT_FALLBACK_CONFIG: FallbackConfig = {
  primaryProvider: 'anthropic',
  fallbackProviders: ['openai', 'gemini', 'vertex'],
  maxRetriesPerProvider: 3,
  recoveryWindowMs: 60_000,
  maxConsecutiveFailures: 3,
  enableConversationTracking: true,
};

/**
 * Create a new provider health record.
 */
function createProviderHealth(provider: string): ProviderHealth {
  return {
    provider,
    status: 'healthy',
    rateLimitedAt: null,
    retryAfter: null,
    retryCount: 0,
    consecutiveFailures: 0,
    lastFailure: null,
    lastSuccess: null,
    totalRequests: 0,
    totalFailures: 0,
  };
}

/**
 * Default conversation state.
 */
function createConversationState(
  conversationId: string,
  boundaryId: number = 0,
): ConversationState {
  return {
    conversationId,
    messages: [],
    currentProvider: null,
    providerHistory: [],
    boundaryId,
  };
}

/**
 * FallbackManager tracks provider health and selects the best available
 * provider from a priority-ordered list.
 *
 * Features:
 * - Provider health tracking (healthy, rate_limited, failed, recovering)
 * - Priority-based provider selection with fallback ordering
 * - Retry counting with max retry limits per provider
 * - Recovery window detection (rate-limited providers may recover)
 * - Conversation state tracking across provider switches
 * - Conversation boundary cleanup
 * - Partial failure handling (some providers down, others available)
 */
export class FallbackManager {
  private config: FallbackConfig;
  private providers: Map<string, ProviderHealth>;
  private conversation: ConversationState | null;
  private now: () => number;

  constructor(config: Partial<FallbackConfig> = {}, now?: () => number) {
    this.config = { ...DEFAULT_FALLBACK_CONFIG, ...config };
    this.providers = new Map();
    this.conversation = null;
    this.now = now ?? (() => Date.now());

    // Initialize health records for all configured providers
    const allProviders = new Set([
      this.config.primaryProvider,
      ...this.config.fallbackProviders,
    ]);
    for (const provider of allProviders) {
      this.providers.set(provider, createProviderHealth(provider));
    }
  }

  // --- Configuration ---

  /** Get the current fallback configuration. */
  getConfig(): FallbackConfig {
    return { ...this.config };
  }

  /** Update the fallback configuration. */
  updateConfig(partial: Partial<FallbackConfig>): void {
    this.config = { ...this.config, ...partial };
  }

  // --- Provider Health ---

  /** Get health record for a specific provider. */
  getProviderHealth(provider: string): ProviderHealth | null {
    return this.providers.get(provider) ?? null;
  }

  /** Get health records for all providers. */
  getAllProviderHealth(): ProviderHealth[] {
    return Array.from(this.providers.values());
  }

  /** Get providers ordered by selection priority (healthy first, then by config order). */
  getOrderedProviders(): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();

    const addIfKnown = (provider: string) => {
      if (this.providers.has(provider) && !seen.has(provider)) {
        seen.add(provider);
        ordered.push(provider);
      }
    };

    addIfKnown(this.config.primaryProvider);
    for (const p of this.config.fallbackProviders) {
      addIfKnown(p);
    }

    return ordered;
  }

  /** Record a successful request on a provider. */
  recordSuccess(provider: string): void {
    const health = this.providers.get(provider);
    if (!health) {
      this.providers.set(provider, createProviderHealth(provider));
      this.providers.get(provider)!.totalRequests = 1;
      this.providers.get(provider)!.lastSuccess = this.now();
      return;
    }

    health.totalRequests += 1;
    health.lastSuccess = this.now();
    health.consecutiveFailures = 0;

    if (health.status === 'rate_limited' || health.status === 'recovering') {
      health.status = 'healthy';
      health.rateLimitedAt = null;
      health.retryAfter = null;
      health.retryCount = 0;
    } else if (health.status === 'failed') {
      health.status = 'recovering';
    }

    this.providers.set(provider, health);

    // Update conversation state if tracking is enabled
    if (this.config.enableConversationTracking && this.conversation) {
      this.conversation.currentProvider = provider;
    }
  }

  /** Record a rate limit on a provider. */
  recordRateLimit(provider: string, retryAfterMs: number | null = null): void {
    const health = this.providers.get(provider);
    if (!health) {
      this.providers.set(provider, createProviderHealth(provider));
      this.recordRateLimit(provider, retryAfterMs);
      return;
    }

    health.totalRequests += 1;
    health.totalFailures += 1;
    health.consecutiveFailures += 1;
    health.rateLimitedAt = this.now();
    health.retryAfter = retryAfterMs;
    health.lastFailure = this.now();
    health.retryCount += 1;

    if (health.consecutiveFailures >= this.config.maxConsecutiveFailures) {
      health.status = 'failed';
    } else {
      health.status = 'rate_limited';
    }

    this.providers.set(provider, health);
  }

  /** Record a generic failure on a provider. */
  recordFailure(provider: string): void {
    const health = this.providers.get(provider);
    if (!health) {
      this.providers.set(provider, createProviderHealth(provider));
      this.recordFailure(provider);
      return;
    }

    health.totalRequests += 1;
    health.totalFailures += 1;
    health.consecutiveFailures += 1;
    health.lastFailure = this.now();
    health.retryCount += 1;

    if (health.consecutiveFailures >= this.config.maxConsecutiveFailures) {
      health.status = 'failed';
    } else if (health.status !== 'rate_limited') {
      health.status = 'failed';
    }

    this.providers.set(provider, health);
  }

  /** Mark a provider as recovered (manually or via health check). */
  markRecovered(provider: string): void {
    const health = this.providers.get(provider);
    if (!health) return;

    health.status = 'healthy';
    health.rateLimitedAt = null;
    health.retryAfter = null;
    health.consecutiveFailures = 0;
    health.retryCount = 0;
    this.providers.set(provider, health);
  }

  /** Check if a provider is currently rate limited. */
  isRateLimited(provider: string): boolean {
    const health = this.providers.get(provider);
    if (!health) return false;
    return health.status === 'rate_limited';
  }

  /** Check if a provider is available for requests (not failed or persistently rate limited). */
  isAvailable(provider: string): boolean {
    const health = this.providers.get(provider);
    if (!health) return false;

    if (health.status === 'failed') return false;
    if (health.status === 'healthy') return true;

    // rate_limited or recovering - check if recovery window has passed
    if (health.status === 'rate_limited' && health.rateLimitedAt !== null) {
      const elapsed = this.now() - health.rateLimitedAt;
      const retryAfter = health.retryAfter ?? 0;
      // Provider is available when EITHER the server's retryAfter OR our
      // recovery window has elapsed (whichever is sooner).
      if (elapsed >= Math.min(retryAfter, this.config.recoveryWindowMs)) {
        return true; // May have recovered
      }
    }

    return false;
  }

  // --- Provider Selection ---

  /**
   * Select the best available provider for a new request.
   *
   * Selection logic:
   * 1. Try primary provider first (if healthy or may have recovered)
   * 2. Try fallback providers in order
   * 3. Skip providers that are failed or still within rate limit recovery window
   * 4. Track skipped providers with reasons
   */
  selectProvider(): FallbackDecision {
    const skipped: Array<{ provider: string; reason: string }> = [];
    const ordered = this.getOrderedProviders();

    for (const provider of ordered) {
      const health = this.providers.get(provider);
      if (!health) {
        skipped.push({ provider, reason: 'unknown provider' });
        continue;
      }

      if (health.status === 'healthy') {
        return {
          selectedProvider: provider,
          reason: health.status === 'healthy' && provider === this.config.primaryProvider
            ? 'primary provider healthy'
            : `provider ${provider} healthy`,
          isFallback: provider !== this.config.primaryProvider,
          skippedProviders: skipped,
        };
      }

      if (health.status === 'rate_limited' || health.status === 'recovering') {
        if (health.rateLimitedAt !== null) {
          const elapsed = this.now() - health.rateLimitedAt;
          const retryAfter = health.retryAfter ?? 0;
          if (elapsed >= Math.max(retryAfter, this.config.recoveryWindowMs)) {
            // May have recovered - allow tentative selection
            return {
              selectedProvider: provider,
              reason: `provider ${provider} may have recovered after ${Math.round(elapsed)}ms`,
              isFallback: provider !== this.config.primaryProvider,
              skippedProviders: skipped,
            };
          }
        }
        skipped.push({
          provider,
          reason: `rate limited (retry after ${health.retryAfter ?? 'unknown'}ms)`,
        });
        continue;
      }

      if (health.status === 'failed') {
        skipped.push({
          provider,
          reason: `failed (${health.consecutiveFailures} consecutive failures)`,
        });
        continue;
      }

      skipped.push({ provider, reason: `unknown status: ${health.status}` });
    }

    return {
      selectedProvider: null,
      reason: 'no available providers',
      isFallback: false,
      skippedProviders: skipped,
    };
  }

  /** Select a provider and record the attempt. */
  selectAndAttempt(): FallbackDecision & { attemptedProvider: string | null } {
    const decision = this.selectProvider();
    if (decision.selectedProvider) {
      const health = this.providers.get(decision.selectedProvider);
      if (health) {
        health.totalRequests += 1;
        this.providers.set(decision.selectedProvider, health);
      }
    }
    return { ...decision, attemptedProvider: decision.selectedProvider };
  }

  // --- Retry Management ---

  /** Check if a provider has exceeded its max retry count. */
  isRetryExhausted(provider: string): boolean {
    const health = this.providers.get(provider);
    if (!health) return false;
    return health.retryCount >= this.config.maxRetriesPerProvider;
  }

  /** Increment retry count for a provider. */
  incrementRetry(provider: string): void {
    const health = this.providers.get(provider);
    if (!health) return;
    health.retryCount += 1;
    health.lastFailure = this.now();
    this.providers.set(provider, health);
  }

  /** Reset retry count for a provider. */
  resetRetryCount(provider: string): void {
    const health = this.providers.get(provider);
    if (!health) return;
    health.retryCount = 0;
    this.providers.set(provider, health);
  }

  // --- Conversation State ---

  /** Get the current conversation state. */
  getConversationState(): ConversationState | null {
    return this.conversation;
  }

  /** Initialize or reset conversation state. */
  initConversation(conversationId: string): void {
    if (!this.config.enableConversationTracking) {
      this.conversation = null;
      return;
    }
    this.conversation = createConversationState(conversationId);
  }

  /** Add a message to the conversation state. */
  addMessage(role: string, content: string): void {
    if (!this.config.enableConversationTracking || !this.conversation) return;
    this.conversation.messages.push({ role, content });
  }

  /** Get all messages in the current conversation. */
  getMessages(): ConversationMessage[] {
    return this.conversation ? [...this.conversation.messages] : [];
  }

  /** Record a provider switch in conversation history. */
  recordProviderSwitch(fromProvider: string | null, toProvider: string, reason: string): void {
    if (!this.config.enableConversationTracking || !this.conversation) return;

    this.conversation.providerHistory.push({
      provider: toProvider,
      switchedAt: this.now(),
      reason,
    });
    this.conversation.currentProvider = toProvider;
  }

  /** Reset conversation state at a conversation boundary. */
  resetConversationBoundary(newConversationId?: string): void {
    let nextBoundaryId = 0;
    if (this.conversation) {
      nextBoundaryId = this.conversation.boundaryId + 1;
    }

    if (newConversationId) {
      this.conversation = createConversationState(newConversationId, nextBoundaryId);
    } else {
      this.conversation = null;
    }
  }

  /** Check if conversation tracking is enabled. */
  isConversationTrackingEnabled(): boolean {
    return this.config.enableConversationTracking;
  }

  // --- Utility ---

  /** Get summary statistics across all providers. */
  getSummary(): {
    totalProviders: number;
    healthyProviders: number;
    rateLimitedProviders: number;
    failedProviders: number;
    totalRequests: number;
    totalFailures: number;
  } {
    const healths = Array.from(this.providers.values());
    return {
      totalProviders: healths.length,
      healthyProviders: healths.filter((h) => h.status === 'healthy').length,
      rateLimitedProviders: healths.filter((h) => h.status === 'rate_limited').length,
      failedProviders: healths.filter((h) => h.status === 'failed').length,
      totalRequests: healths.reduce((sum, h) => sum + h.totalRequests, 0),
      totalFailures: healths.reduce((sum, h) => sum + h.totalFailures, 0),
    };
  }

  /** Reset all provider health records (for testing or reconfiguration). */
  reset(): void {
    this.providers.clear();
    const allProviders = new Set([
      this.config.primaryProvider,
      ...this.config.fallbackProviders,
    ]);
    for (const provider of allProviders) {
      this.providers.set(provider, createProviderHealth(provider));
    }
    this.conversation = null;
  }
}

/**
 * Create a FallbackManager with sensible defaults for a common primary +
 * fallback provider setup.
 */
export function createFallbackManager(
  primaryProvider: string,
  fallbackProviders: string[],
  config?: Partial<FallbackConfig>,
): FallbackManager {
  return new FallbackManager({
    primaryProvider,
    fallbackProviders,
    ...config,
  });
}