/**
 * BUG REPRODUCTION TEST: Chat channel loading spinner stuck indefinitely
 *
 * User reports: "Chat channels take forever to load - loading spinner indefinitely
 * when clicking on a chat channel"
 *
 * Root cause: loadChatHistory sets loadingHistory[channelId] = true, then calls
 * window.server.chat.getHistory via ws.sendRaw(). If the WS is disconnected,
 * sendRaw silently drops the message (no error, no response). Since the only
 * way loadingHistory is set back to false is via the onHistory event handler,
 * the spinner never stops.
 *
 * Additionally, even when connected, if the server responds with an 'error' event
 * (permission denied, chat not available, etc.) instead of 'chat:history', the
 * loadingHistory flag is never reset.
 *
 * This test simulates the channelStore behavior to reproduce the stuck spinner.
 */
import { describe, it, expect, beforeEach } from 'vitest';

// ============================================================================
// Simulate the relevant parts of channelStore
// ============================================================================

interface StoreState {
  chatMessages: Map<string, any[]>;
  loadingHistory: Map<string, boolean>;
  hasMoreHistory: Map<string, boolean>;
}

function createMockStore() {
  let state: StoreState = {
    chatMessages: new Map(),
    loadingHistory: new Map(),
    hasMoreHistory: new Map(),
  };

  // Track whether sendRaw actually delivered the message
  let wsConnected = true;
  let historyCallbacks: Array<(data: any) => void> = [];
  let getHistoryCalls: Array<{ channelId: string; before?: string; limit?: number }> = [];

  const store = {
    getState: () => state,
    setState: (update: Partial<StoreState>) => {
      state = { ...state, ...update };
    },

    // Simulate window.server.chat.getHistory (uses sendRaw)
    getHistory: (channelId: string, before?: string, limit?: number) => {
      getHistoryCalls.push({ channelId, before, limit });
      // sendRaw silently drops message if WS is not connected
      if (wsConnected) {
        // Simulate server responding asynchronously
        // In real code, server sends chat:history event which triggers onHistory callback
      }
      // NOTE: sendRaw returns void and does NOT throw if WS is disconnected
    },

    // Simulate window.server.chat.onHistory
    onHistory: (callback: (data: any) => void) => {
      historyCallbacks.push(callback);
      return () => {
        historyCallbacks = historyCallbacks.filter(cb => cb !== callback);
      };
    },

    // Simulate the server sending a chat:history response
    simulateHistoryResponse: (channelId: string, messages: any[], hasMore: boolean) => {
      for (const cb of historyCallbacks) {
        cb({ channelId, messages, hasMore });
      }
    },

    // Simulate the server sending an error response (not chat:history)
    simulateErrorResponse: (_code: string, _message: string) => {
      // Error events don't trigger onHistory - they go to a different handler
      // The loadingHistory flag is NOT reset
    },

    // Simulate loadChatHistory (from channelStore line 426-434)
    loadChatHistory: (channelId: string) => {
      if (state.loadingHistory.get(channelId)) return;
      if (state.hasMoreHistory.get(channelId) === false) return;
      const msgs = state.chatMessages.get(channelId) || [];
      const _oldest = msgs[0]?.createdAt;

      // Set loading to true
      const updatedLoading = new Map(state.loadingHistory);
      updatedLoading.set(channelId, true);
      state = { ...state, loadingHistory: updatedLoading };

      // Send the WS message (fire-and-forget via sendRaw)
      store.getHistory(channelId, _oldest, 50);
    },

    // Simulate selectChannel (from channelStore line 177-206)
    selectChannel: (channelId: string) => {
      const channel = { enabledFeatures: ['chat'] };
      if (channel?.enabledFeatures.includes('chat') && !state.chatMessages.has(channelId)) {
        store.getHistory(channelId, undefined, 50);
      }
    },

    // Simulate the onHistory handler (from channelStore line 645-649)
    setupHistoryListener: () => {
      return store.onHistory((data: any) => {
        const { channelId, messages: newMessages, hasMore } = data;
        const existing = state.chatMessages.get(channelId) || [];
        const reversed = [...newMessages].reverse();
        const existingIds = new Set(existing.map((m: any) => m.id));
        const filtered = reversed.filter((m: any) => !existingIds.has(m.id));

        const updatedMessages = new Map(state.chatMessages);
        updatedMessages.set(channelId, [...filtered, ...existing]);
        const updatedLoading = new Map(state.loadingHistory);
        updatedLoading.set(channelId, false);
        const updatedHasMore = new Map(state.hasMoreHistory);
        updatedHasMore.set(channelId, hasMore);

        state = {
          ...state,
          chatMessages: updatedMessages,
          loadingHistory: updatedLoading,
          hasMoreHistory: updatedHasMore,
        };
      });
    },

    // Test helpers
    setWsConnected: (connected: boolean) => { wsConnected = connected; },
    getGetHistoryCalls: () => getHistoryCalls,
    clearGetHistoryCalls: () => { getHistoryCalls = []; },
    isLoading: (channelId: string) => state.loadingHistory.get(channelId) === true,
  };

  return store;
}

// ============================================================================
// Tests
// ============================================================================

describe('Chat Channel Loading Spinner Bug', () => {
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
  });

  describe('Normal flow (no bug)', () => {
    it('should clear loading spinner when server responds with chat:history', () => {
      const cleanup = store.setupHistoryListener();

      // User clicks on channel - selectChannel fires
      store.selectChannel('ch_test');

      // ChatPanel useEffect fires - loadChatHistory called
      store.loadChatHistory('ch_test');
      expect(store.isLoading('ch_test')).toBe(true);

      // Server responds with chat:history
      store.simulateHistoryResponse('ch_test', [], false);
      expect(store.isLoading('ch_test')).toBe(false);

      cleanup();
    });

    it('should show welcome message when empty channel finishes loading', () => {
      const cleanup = store.setupHistoryListener();

      store.loadChatHistory('ch_empty');
      expect(store.isLoading('ch_empty')).toBe(true);

      // Server responds with empty messages
      store.simulateHistoryResponse('ch_empty', [], false);

      // Loading is done
      expect(store.isLoading('ch_empty')).toBe(false);

      // Messages are empty (Welcome to #channelName should show)
      const messages = store.getState().chatMessages.get('ch_empty') || [];
      expect(messages).toHaveLength(0);
      expect(store.getState().hasMoreHistory.get('ch_empty')).toBe(false);

      cleanup();
    });
  });

  describe('BUG: Loading spinner stuck when WS is disconnected', () => {
    it('should get stuck when sendRaw silently drops the message', () => {
      const cleanup = store.setupHistoryListener();

      // WS is disconnected (e.g., during reconnection)
      store.setWsConnected(false);

      // User clicks on channel - selectChannel fires
      store.selectChannel('ch_test');

      // ChatPanel useEffect fires - loadChatHistory called
      store.loadChatHistory('ch_test');

      // loadingHistory is true (spinner showing)
      expect(store.isLoading('ch_test')).toBe(true);

      // The getHistory call was made but sendRaw silently dropped it
      expect(store.getGetHistoryCalls()).toHaveLength(2); // one from selectChannel, one from loadChatHistory

      // No server response will ever come - spinner is STUCK
      // Wait some time...
      // loadingHistory is STILL true - THIS IS THE BUG
      expect(store.isLoading('ch_test')).toBe(true);

      cleanup();
    });
  });

  describe('BUG: Loading spinner stuck when server returns error', () => {
    it('should get stuck when server responds with error instead of chat:history', () => {
      const cleanup = store.setupHistoryListener();

      // WS is connected
      store.setWsConnected(true);

      // User clicks on channel
      store.loadChatHistory('ch_test');
      expect(store.isLoading('ch_test')).toBe(true);

      // Server responds with ERROR (e.g., permission denied, chat not available)
      // This sends { type: 'error', ... } NOT { type: 'chat:history', ... }
      store.simulateErrorResponse('PERMISSION_DENIED', 'Permission denied');

      // The onHistory handler is never called because the error event has a different type
      // loadingHistory is STILL true - THIS IS THE BUG
      expect(store.isLoading('ch_test')).toBe(true);

      cleanup();
    });
  });

  describe('BUG: Loading spinner stuck when listener is not active', () => {
    it('should get stuck when onHistory listener has been removed (e.g., during clearAll)', () => {
      // Setup listener then immediately remove it (simulating clearAll during server switch)
      const cleanup = store.setupHistoryListener();
      cleanup(); // Listener removed

      // User clicks on channel
      store.loadChatHistory('ch_test');
      expect(store.isLoading('ch_test')).toBe(true);

      // Server responds with chat:history, but no listener is active
      store.simulateHistoryResponse('ch_test', [], false);

      // loadingHistory is STILL true because the listener was removed
      // THIS IS THE BUG
      expect(store.isLoading('ch_test')).toBe(true);

      // Even after re-setting up listeners, the state is still stuck
      const cleanup2 = store.setupHistoryListener();
      expect(store.isLoading('ch_test')).toBe(true);

      cleanup2();
    });
  });

  describe('BUG: No timeout/recovery for stuck loading state', () => {
    it('should NOT have a mechanism to recover from stuck loading state', () => {
      const cleanup = store.setupHistoryListener();

      // loadChatHistory is called, sets loadingHistory = true
      store.loadChatHistory('ch_test');
      expect(store.isLoading('ch_test')).toBe(true);

      // The only way to clear loadingHistory is via onHistory callback
      // There is NO:
      // - Timeout to reset loadingHistory after N seconds
      // - Error handler to reset loadingHistory on WS error
      // - Retry logic to re-send getHistory if no response
      // - Manual reset when user re-clicks the channel

      // Additionally, once loadingHistory is true, loadChatHistory short-circuits:
      store.clearGetHistoryCalls();
      store.loadChatHistory('ch_test');
      expect(store.getGetHistoryCalls()).toHaveLength(0); // No new request sent!

      // The channel is permanently stuck in loading state
      // The only "fix" is to switch to a different server (which calls clearAll)
      // or reload the page

      cleanup();
    });

    it('should prevent re-requesting history when stuck in loading state', () => {
      const cleanup = store.setupHistoryListener();

      // First request gets stuck
      store.loadChatHistory('ch_stuck');
      expect(store.isLoading('ch_stuck')).toBe(true);

      // User switches away and back to the channel
      // ChatPanel re-mounts, useEffect fires again
      // But loadChatHistory guard prevents re-request:
      store.clearGetHistoryCalls();
      store.loadChatHistory('ch_stuck');

      // No new request was sent because loadingHistory is still true
      expect(store.getGetHistoryCalls()).toHaveLength(0);
      // Still stuck
      expect(store.isLoading('ch_stuck')).toBe(true);

      cleanup();
    });
  });
});
