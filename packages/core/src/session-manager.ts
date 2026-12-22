/**
 * Session-level fallback state tracking.
 *
 * Tracks whether fallback is currently active for each conversation/session,
 * so that fallback behavior persists across multiple requests in the same
 * conversation. When a conversation ends, state is cleaned up so the primary
 * provider is used for new conversations.
 *
 * This module is provider-agnostic and does not perform HTTP requests itself.
 * It is designed to be used by proxy plugins (e.g., retry plugin) or client
 * code to decide which provider to send a request to and to persist that
 * decision across the lifetime of a session.
 *
 * Zero external dependencies.
 */

import type { Provider } from "./types.js";
import type { ProviderSwitchRecord } from "./fallback.js";

/**
 * Per-session fallback state.
 */
export interface SessionFallbackState {
	/** Session identifier. */
	sessionId: string;
	/** Associated conversation ID (null when conversation tracking is disabled). */
	conversationId: string | null;
	/** Primary (preferred) provider for this session, set on first request. */
	primaryProvider: Provider;
	/** Provider currently handling requests for this session. */
	activeProvider: Provider;
	/** Whether fallback is currently active (activeProvider differs from primaryProvider). */
	isFallbackActive: boolean;
	/** The fallback provider in use (null when not in fallback). */
	fallbackProvider: Provider | null;
	/** Model to use when falling back to the fallback provider. */
	fallbackModel: string;
	/** History of provider switches in this session. */
	switchHistory: ProviderSwitchRecord[];
	/** Timestamp when the session was created (milliseconds). */
	createdAt: number;
	/** Timestamp of last activity (milliseconds). */
	lastActivity: number;
}

/**
 * Configuration for the SessionManager.
 */
export interface SessionManagerConfig {
	/** Idle timeout in milliseconds after which a stale session is cleaned up. Default: 10 minutes. */
	ttlMs?: number;
	/** Whether conversation tracking is enabled. Default: true. */
	enableConversationTracking?: boolean;
	/** Clock function for testing. Default: Date.now. */
	now?: () => number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes

function createSessionState(
	sessionId: string,
	primaryProvider: Provider,
	now: number,
): SessionFallbackState {
	return {
		sessionId,
		conversationId: null,
		primaryProvider,
		activeProvider: primaryProvider,
		isFallbackActive: false,
		fallbackProvider: null,
		fallbackModel: "",
		switchHistory: [],
		createdAt: now,
		lastActivity: now,
	};
}

/**
 * SessionManager tracks per-session fallback state across provider switches.
 *
 * Features:
 * - Per-session state keyed by session ID
 * - Activate fallback: mark a session as using a fallback provider instead of primary
 * - Reset to primary: clear fallback state so the primary provider is used again
 * - Conversation end cleanup: remove session state when a conversation completes
 * - TTL-based cleanup of stale sessions
 * - Switch history for observability
 */
export class SessionManager {
	private sessions: Map<string, SessionFallbackState>;
	private config: SessionManagerConfig;
	private now: () => number;

	constructor(config: SessionManagerConfig = {}) {
		this.sessions = new Map();
		this.config = {
			ttlMs: config.ttlMs ?? DEFAULT_TTL_MS,
			enableConversationTracking: config.enableConversationTracking ?? true,
			now: config.now,
		};
		this.now = config.now ?? (() => Date.now());
	}

	// --- Session lifecycle ---

	/**
	 * Get or create session state for the given session ID.
	 *
	 * The primary provider is captured on first call and never overwritten,
	 * so subsequent requests in the same conversation keep the same primary.
	 */
	getOrCreateSession(sessionId: string, primaryProvider: Provider): SessionFallbackState {
		let state = this.sessions.get(sessionId);
		if (!state) {
			state = createSessionState(sessionId, primaryProvider, this.now());
			this.sessions.set(sessionId, state);
		}
		state.lastActivity = this.now();
		return state;
	}

	/** Get session state if it exists, otherwise null. */
	getSession(sessionId: string): SessionFallbackState | null {
		return this.sessions.get(sessionId) ?? null;
	}

	/** Get the provider currently handling requests for the session. */
	getActiveProvider(sessionId: string): Provider | null {
		const state = this.sessions.get(sessionId);
		if (!state) return null;
		state.lastActivity = this.now();
		return state.activeProvider;
	}

	/** Whether fallback is currently active for the session. */
	isFallbackActive(sessionId: string): boolean {
		const state = this.sessions.get(sessionId);
		if (!state) return false;
		state.lastActivity = this.now();
		return state.isFallbackActive;
	}

	// --- Fallback switching ---

	/**
	 * Activate fallback for the session. Marks the session as using the
	 * fallback provider instead of the primary. Subsequent requests in this
	 * conversation will use the fallback provider until resetToPrimary or
	 * endConversation is called.
	 *
	 * Returns the updated session state.
	 */
	activateFallback(
		sessionId: string,
		fallbackProvider: Provider,
		fallbackModel: string,
		reason: string,
	): SessionFallbackState {
		const state = this.getOrCreateSession(sessionId, fallbackProvider);
		const wasInFallback = state.isFallbackActive;
		const previousProvider = state.activeProvider;

		state.isFallbackActive = true;
		state.fallbackProvider = fallbackProvider;
		state.fallbackModel = fallbackModel;
		state.activeProvider = fallbackProvider;
		state.lastActivity = this.now();

		if (!wasInFallback || previousProvider !== fallbackProvider) {
			state.switchHistory.push({
				provider: fallbackProvider,
				switchedAt: this.now(),
				reason: wasInFallback
					? `fallback switch ${previousProvider} -> ${fallbackProvider}: ${reason}`
					: `activated fallback: ${reason}`,
			});
		}

		return state;
	}

	/**
	 * Reset the session back to its primary provider. Clears fallback state so
	 * new requests use the primary provider again. Returns null if the session
	 * does not exist.
	 */
	resetToPrimary(sessionId: string): SessionFallbackState | null {
		const state = this.sessions.get(sessionId);
		if (!state) return null;

		if (state.isFallbackActive && state.fallbackProvider) {
			state.switchHistory.push({
				provider: state.primaryProvider,
				switchedAt: this.now(),
				reason: `reset to primary ${state.primaryProvider} after fallback ${state.fallbackProvider}`,
			});
		}

		state.isFallbackActive = false;
		state.fallbackProvider = null;
		state.fallbackModel = "";
		state.activeProvider = state.primaryProvider;
		state.lastActivity = this.now();
		return state;
	}

	// --- Conversation end ---

	/**
	 * End the conversation and clean up session state. After this call, the
	 * session no longer has fallback state and a new conversation will start
	 * with the primary provider. Returns true if a session was removed.
	 */
	endConversation(sessionId: string): boolean {
		const state = this.sessions.get(sessionId);
		if (!state) return false;

		if (
			this.config.enableConversationTracking &&
			state.switchHistory.length > 0 &&
			state.isFallbackActive
		) {
			state.switchHistory.push({
				provider: state.primaryProvider,
				switchedAt: this.now(),
				reason: `conversation end: reset fallback ${state.fallbackProvider} -> primary ${state.primaryProvider}`,
			});
		}

		this.sessions.delete(sessionId);
		return true;
	}

	// --- Cleanup ---

	/**
	 * Clean up sessions that have been idle longer than the TTL.
	 * Returns the number of sessions removed.
	 */
	cleanupStaleSessions(): number {
		const now = this.now();
		const toRemove: string[] = [];
		for (const [sessionId, state] of this.sessions) {
			if (now - state.lastActivity > (this.config.ttlMs ?? DEFAULT_TTL_MS)) {
				toRemove.push(sessionId);
			}
		}
		for (const sessionId of toRemove) {
			this.sessions.delete(sessionId);
		}
		return toRemove.length;
	}

	// --- Inspection ---

	/** Get all session states (for monitoring/debugging). */
	getAllSessions(): SessionFallbackState[] {
		return Array.from(this.sessions.values());
	}

	/** Get the count of active sessions. */
	getSessionCount(): number {
		return this.sessions.size;
	}

	/** Clear all sessions (primarily for testing). */
	clear(): void {
		this.sessions.clear();
	}

	/** Get the current config. */
	getConfig(): SessionManagerConfig {
		return { ...this.config };
	}
}
