import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
	SessionManager,
	type SessionFallbackState,
} from "../dist/session-manager.js";

// Helper to create a manager with a controllable clock
function createManagerWithClock(
	config: { ttlMs?: number; now?: () => number } = {},
	startTime = 1_000_000_000_000,
) {
	let now = startTime;
	const manager = new SessionManager({
		ttlMs: config.ttlMs,
		now: () => now,
	});
	return {
		manager,
		advance: (ms: number) => (now += ms),
		now: () => now,
	};
}

function expectSessionState(
	state: SessionFallbackState | null,
	overrides: Partial<SessionFallbackState>,
): void {
	assert.ok(state, "session state should exist");
	assert.equal(state!.sessionId, overrides.sessionId ?? "sess-1");
	assert.equal(state!.primaryProvider, overrides.primaryProvider ?? "anthropic");
	assert.equal(state!.activeProvider, overrides.activeProvider ?? "anthropic");
	assert.equal(state!.isFallbackActive, overrides.isFallbackActive ?? false);
	assert.equal(
		state!.fallbackProvider,
		overrides.fallbackProvider ?? null,
	);
	assert.equal(state!.fallbackModel, overrides.fallbackModel ?? "");
	assert.equal(state!.lastActivity, overrides.lastActivity ?? 1_000_000_000_000);
}

describe("SessionManager", () => {
	describe("construction and defaults", () => {
		it("initializes with default config", () => {
			const { manager } = createManagerWithClock();
			const config = manager.getConfig();
			assert.equal(config.ttlMs, 10 * 60 * 1000);
			assert.equal(config.enableConversationTracking, true);
			assert.equal(manager.getSessionCount(), 0);
		});

		it("accepts custom ttl and clock", () => {
			const { manager } = createManagerWithClock({ ttlMs: 5_000 });
			assert.equal(manager.getConfig().ttlMs, 5_000);
		});
	});

	describe("session creation and retrieval", () => {
		it("creates a session on first getOrCreateSession", () => {
			const { manager } = createManagerWithClock();
			const state = manager.getOrCreateSession("sess-1", "anthropic");
			expectSessionState(state, {
				sessionId: "sess-1",
				primaryProvider: "anthropic",
				activeProvider: "anthropic",
				isFallbackActive: false,
			});
			assert.equal(manager.getSessionCount(), 1);
		});

		it("returns the same session on subsequent calls and updates lastActivity", () => {
			const { manager, advance, now } = createManagerWithClock();
			const first = manager.getOrCreateSession("sess-1", "anthropic");
			advance(1_000);
			const second = manager.getOrCreateSession("sess-1", "openai");
			assert.strictEqual(first, second);
			// primary provider is not overwritten
			assert.equal(second.primaryProvider, "anthropic");
			assert.equal(second.lastActivity, now());
		});

		it("getSession returns null for unknown session", () => {
			const { manager } = createManagerWithClock();
			assert.equal(manager.getSession("missing"), null);
		});

		it("tracks multiple independent sessions", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.getOrCreateSession("sess-2", "openai");
			assert.equal(manager.getSessionCount(), 2);
			assert.equal(manager.getActiveProvider("sess-1"), "anthropic");
			assert.equal(manager.getActiveProvider("sess-2"), "openai");
		});
	});

	describe("getActiveProvider and isFallbackActive", () => {
		it("reports primary provider as active before fallback", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			assert.equal(manager.getActiveProvider("sess-1"), "anthropic");
			assert.equal(manager.isFallbackActive("sess-1"), false);
		});

		it("returns null for unknown session", () => {
			const { manager } = createManagerWithClock();
			assert.equal(manager.getActiveProvider("missing"), null);
			assert.equal(manager.isFallbackActive("missing"), false);
		});
	});

	describe("activateFallback", () => {
		it("marks session as using fallback provider", () => {
			const { manager, now } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			const state = manager.activateFallback(
				"sess-1",
				"openai",
				"gpt-4",
				"primary rate limited",
			);
			expectSessionState(state, {
				sessionId: "sess-1",
				primaryProvider: "anthropic",
				activeProvider: "openai",
				isFallbackActive: true,
				fallbackProvider: "openai",
				fallbackModel: "gpt-4",
				lastActivity: now(),
			});
			assert.equal(manager.isFallbackActive("sess-1"), true);
			assert.equal(manager.getActiveProvider("sess-1"), "openai");
		});

		it("records a switch in history when activating fallback", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.activateFallback("sess-1", "openai", "gpt-4", "rate limited");
			const state = manager.getSession("sess-1")!;
			assert.equal(state.switchHistory.length, 1);
			assert.equal(state.switchHistory[0].provider, "openai");
			assert.equal(state.switchHistory[0].reason, "activated fallback: rate limited");
		});

		it("creates session with fallback provider as primary when activating on unknown session", () => {
			const { manager } = createManagerWithClock();
			const state = manager.activateFallback("sess-1", "openai", "", "fallback");
			// Primary was set to openai (first provider seen), active is openai, not in fallback
			assert.equal(state.primaryProvider, "openai");
			assert.equal(state.activeProvider, "openai");
			assert.equal(state.isFallbackActive, true);
		});

		it("records a new switch when changing fallback provider", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.activateFallback("sess-1", "openai", "gpt-4", "rate limited");
			manager.activateFallback("sess-1", "gemini", "gemini-pro", "openai also failed");
			const state = manager.getSession("sess-1")!;
			assert.equal(state.switchHistory.length, 2);
			assert.equal(state.switchHistory[0].provider, "openai");
			assert.equal(state.switchHistory[0].reason, "activated fallback: rate limited");
			assert.equal(state.switchHistory[1].provider, "gemini");
			assert.equal(
				state.switchHistory[1].reason,
				"fallback switch openai -> gemini: openai also failed",
			);
		});
	});

	describe("resetToPrimary", () => {
		it("resets session back to primary provider", () => {
			const { manager, now } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.activateFallback("sess-1", "openai", "gpt-4", "rate limited");
			assert.equal(manager.isFallbackActive("sess-1"), true);

			const state = manager.resetToPrimary("sess-1");
			assert.ok(state);
			expectSessionState(state!, {
				sessionId: "sess-1",
				primaryProvider: "anthropic",
				activeProvider: "anthropic",
				isFallbackActive: false,
				fallbackProvider: null,
				fallbackModel: "",
				lastActivity: now(),
			});
			assert.equal(manager.isFallbackActive("sess-1"), false);
			assert.equal(manager.getActiveProvider("sess-1"), "anthropic");
		});

		it("records a reset switch in history", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.activateFallback("sess-1", "openai", "gpt-4", "rate limited");
			manager.resetToPrimary("sess-1");
			const state = manager.getSession("sess-1")!;
			assert.equal(state.switchHistory.length, 2);
			assert.equal(state.switchHistory[1].provider, "anthropic");
			assert.ok(state.switchHistory[1].reason.includes("reset to primary"), state.switchHistory[1].reason);
		});

		it("returns null for unknown session", () => {
			const { manager } = createManagerWithClock();
			assert.equal(manager.resetToPrimary("missing"), null);
		});

		it("resetToPrimary on non-fallback session is a no-op for history", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.resetToPrimary("sess-1");
			const state = manager.getSession("sess-1")!;
			assert.equal(state.switchHistory.length, 0);
			assert.equal(state.isFallbackActive, false);
		});
	});

	describe("endConversation", () => {
		it("removes session state on conversation end", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.activateFallback("sess-1", "openai", "gpt-4", "rate limited");
			assert.equal(manager.getSessionCount(), 1);

			const removed = manager.endConversation("sess-1");
			assert.equal(removed, true);
			assert.equal(manager.getSessionCount(), 0);
			assert.equal(manager.getSession("sess-1"), null);
			assert.equal(manager.isFallbackActive("sess-1"), false);
		});

		it("returns false for unknown session", () => {
			const { manager } = createManagerWithClock();
			assert.equal(manager.endConversation("missing"), false);
		});
	});

	describe("cleanupStaleSessions", () => {
		it("removes sessions idle longer than TTL", () => {
			const { manager, advance, now } = createManagerWithClock({ ttlMs: 5_000 });
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.getOrCreateSession("sess-2", "openai");

			// Advance past TTL for sess-1 only
			advance(6_000);
			// Touch sess-2 so it stays fresh
			manager.getOrCreateSession("sess-2", "openai");

			const removed = manager.cleanupStaleSessions();
			assert.equal(removed, 1);
			assert.equal(manager.getSession("sess-1"), null);
			assert.equal(manager.getSession("sess-2")?.sessionId, "sess-2");
		});

		it("removes all sessions when all are stale", () => {
			const { manager, advance } = createManagerWithClock({ ttlMs: 1_000 });
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.getOrCreateSession("sess-2", "openai");
			advance(2_000);
			assert.equal(manager.cleanupStaleSessions(), 2);
			assert.equal(manager.getSessionCount(), 0);
		});

		it("removes zero sessions when none are stale", () => {
			const { manager } = createManagerWithClock({ ttlMs: 60_000 });
			manager.getOrCreateSession("sess-1", "anthropic");
			assert.equal(manager.cleanupStaleSessions(), 0);
			assert.equal(manager.getSessionCount(), 1);
		});
	});

	describe("inspection", () => {
		it("getAllSessions returns all session states", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.getOrCreateSession("sess-2", "openai");
			const all = manager.getAllSessions();
			assert.equal(all.length, 2);
			const ids = all.map((s) => s.sessionId).sort();
			assert.deepEqual(ids, ["sess-1", "sess-2"]);
		});

		it("clear removes all sessions", () => {
			const { manager } = createManagerWithClock();
			manager.getOrCreateSession("sess-1", "anthropic");
			manager.clear();
			assert.equal(manager.getSessionCount(), 0);
		});
	});
});
