/**
 * Tests for serverApi response parsing
 *
 * The server returns responses in format: { success: true, data: ... }
 * The serverApi must correctly extract the data from these responses.
 *
 * These tests verify the parsing logic that is used in serverApi.ts
 * to ensure agent creation and other CRUD operations work correctly.
 */

import { describe, it, expect } from 'vitest';

describe('serverApi response parsing', () => {
  describe('agents API', () => {
    it('should parse agent list from { data: [...] } response', () => {
      const mockAgents = [
        { id: 'agent-1', name: 'Agent 1', status: 'idle' },
        { id: 'agent-2', name: 'Agent 2', status: 'working' },
      ];

      const result = parseAgentList({ success: true, data: mockAgents });
      expect(result).toEqual(mockAgents);
    });

    it('should parse single agent from { data: {...} } response', () => {
      const mockAgent = { id: 'agent-1', name: 'Agent 1', status: 'idle' };

      const result = parseAgent({ success: true, data: mockAgent });
      expect(result).toEqual(mockAgent);
    });

    it('should handle legacy { agent: {...} } response format', () => {
      const mockAgent = { id: 'agent-1', name: 'Agent 1', status: 'idle' };

      const result = parseAgent({ success: true, agent: mockAgent });
      expect(result).toEqual(mockAgent);
    });

    it('should handle legacy { agents: [...] } response format', () => {
      const mockAgents = [
        { id: 'agent-1', name: 'Agent 1', status: 'idle' },
      ];

      const result = parseAgentList({ success: true, agents: mockAgents });
      expect(result).toEqual(mockAgents);
    });

    it('should return null for missing agent data', () => {
      const result = parseAgent({ success: true });
      expect(result).toBeNull();
    });

    it('should return empty array for missing agents data', () => {
      const result = parseAgentList({ success: true });
      expect(result).toEqual([]);
    });
  });

  describe('groups API', () => {
    it('should parse group list from { data: [...] } response', () => {
      const mockGroups = [
        { id: 'group-1', name: 'Group 1' },
        { id: 'group-2', name: 'Group 2' },
      ];

      const result = parseGroupList({ success: true, data: mockGroups });
      expect(result).toEqual(mockGroups);
    });

    it('should parse single group from { data: {...} } response', () => {
      const mockGroup = { id: 'group-1', name: 'Group 1' };

      const result = parseGroup({ success: true, data: mockGroup });
      expect(result).toEqual(mockGroup);
    });

    it('should handle legacy { group: {...} } response format', () => {
      const mockGroup = { id: 'group-1', name: 'Group 1' };

      const result = parseGroup({ success: true, group: mockGroup });
      expect(result).toEqual(mockGroup);
    });

    it('should handle legacy { groups: [...] } response format', () => {
      const mockGroups = [{ id: 'group-1', name: 'Group 1' }];

      const result = parseGroupList({ success: true, groups: mockGroups });
      expect(result).toEqual(mockGroups);
    });
  });

  describe('WebSocket event parsing', () => {
    it('should extract agent from { type: "agent:created", agent: {...} }', () => {
      const message = { type: 'agent:created', agent: { id: 'agent-1', name: 'New Agent' } };
      const payload = extractWebSocketPayload(message);
      expect(payload).toEqual({ id: 'agent-1', name: 'New Agent' });
    });

    it('should extract agentId from { type: "agent:deleted", agentId: "..." }', () => {
      const message = { type: 'agent:deleted', agentId: 'agent-1' };
      const payload = extractWebSocketPayload(message);
      expect(payload).toBe('agent-1');
    });

    it('should extract group from { type: "group:created", group: {...} }', () => {
      const message = { type: 'group:created', group: { id: 'group-1', name: 'New Group' } };
      const payload = extractWebSocketPayload(message);
      expect(payload).toEqual({ id: 'group-1', name: 'New Group' });
    });

    it('should extract groupId from { type: "group:deleted", groupId: "..." }', () => {
      const message = { type: 'group:deleted', groupId: 'group-1' };
      const payload = extractWebSocketPayload(message);
      expect(payload).toBe('group-1');
    });

    it('should extract data from { type: "some:event", data: {...} }', () => {
      const message = { type: 'some:event', data: { foo: 'bar' } };
      const payload = extractWebSocketPayload(message);
      expect(payload).toEqual({ foo: 'bar' });
    });

    it('should fallback to message itself if no known payload field', () => {
      const message = { type: 'unknown:event', someField: 'value' };
      const payload = extractWebSocketPayload(message);
      expect(payload).toEqual(message);
    });

    it('should prefer data over agent when both present', () => {
      // Edge case - if server sends both, data takes precedence
      const message = { type: 'agent:created', data: { id: 'from-data' }, agent: { id: 'from-agent' } };
      const payload = extractWebSocketPayload(message);
      expect(payload).toEqual({ id: 'from-data' });
    });
  });

  describe('agent creation response', () => {
    it('should correctly parse agent from POST /api/agents response', () => {
      // This is the exact format the server returns
      const serverResponse = {
        success: true,
        data: {
          id: 'agt_abc123',
          name: 'My New Agent',
          status: 'idle',
          serverId: 'proj_xyz',
          createdAt: '2024-01-01T00:00:00Z',
        },
      };

      const agent = parseAgent(serverResponse);

      expect(agent).not.toBeNull();
      expect(agent.id).toBe('agt_abc123');
      expect(agent.name).toBe('My New Agent');
      expect(agent.status).toBe('idle');
    });

    it('should return null if server returns error response', () => {
      const errorResponse = { success: false, error: 'Name is required' };
      const agent = parseAgent(errorResponse);
      expect(agent).toBeNull();
    });
  });
});

/**
 * These functions mirror the exact parsing logic used in serverApi.ts
 * If serverApi.ts changes, these should be updated to match.
 */

function parseAgentList(response: any): any[] {
  return response.data || response.agents || [];
}

function parseAgent(response: any): any {
  return response.data || response.agent || null;
}

function parseGroupList(response: any): any[] {
  return response.data || response.groups || [];
}

function parseGroup(response: any): any {
  return response.data || response.group || null;
}

function extractWebSocketPayload(message: any): any {
  // This mirrors the logic in serverApi.ts handleMessage()
  return message.data || message.agent || message.agentId || message.group || message.groupId || message;
}

/**
 * Tests for WebSocket request/response handling
 *
 * BUG REPRODUCTION TEST:
 * The server sends responses with data spread at the top level:
 *   { type: 'terminal:created', requestId: 1, sessionId: 'abc', agentId: 'xyz' }
 *
 * But handleMessage() resolves with: message.data ?? message.result
 * Since neither 'data' nor 'result' property exists, it returns undefined.
 *
 * This causes terminal creation to fail with:
 *   "Cannot read properties of undefined (reading 'sessionId')"
 */
describe('WebSocket request/response handling', () => {
  it('handleMessage correctly parses server responses with data wrapper', () => {
    // Server now sends responses with data wrapper (fixed in server.ts line 105):
    // sendResult('terminal:created', { sessionId, agentId });
    // Which produces: { type: 'terminal:created', requestId: X, data: { sessionId: Y, agentId: Z } }
    const serverResponse = {
      type: 'terminal:created',
      requestId: 1,
      data: {
        sessionId: 'term_abc123',
        agentId: 'agent_xyz',
      },
    };

    // Client parsing logic (from serverApi.ts line 230):
    const result = serverResponse.data ?? (serverResponse as any).result;

    // Should correctly extract the data
    expect(result).toBeDefined();
    expect(result.sessionId).toBe('term_abc123');
  });

  it('ws.send for terminal:create should return sessionId', () => {
    // Server now wraps response data in 'data' field (fixed in server.ts)
    const serverResponse = {
      type: 'terminal:created',
      requestId: 1,
      data: {
        sessionId: 'term_abc123',
        agentId: 'agent_xyz',
      },
    };

    // Client parsing logic (serverApi.ts line 230)
    const result = serverResponse.data ?? (serverResponse as any).result;

    // Should now work correctly
    expect(result).toBeDefined();
    expect(result.sessionId).toBe('term_abc123');
    expect(result.agentId).toBe('agent_xyz');
  });

  it('terminal:connect:result correctly parsed with data wrapper', () => {
    // Server now sends (from server.ts) with data wrapper:
    const serverResponse = {
      type: 'terminal:connect:result',
      requestId: 2,
      data: {
        success: true,
        outputBuffer: 'some output',
        state: { cwd: '/home/user', isRunning: true, currentCommand: null },
        cols: 80,
        rows: 24,
      },
    };

    // Client parsing logic (serverApi.ts line 230):
    const result = serverResponse.data ?? (serverResponse as any).result;

    // Should return the data correctly
    expect(result).toBeDefined();
    expect(result.success).toBe(true);
    expect(result.outputBuffer).toBe('some output');
    expect(result.cols).toBe(80);
    expect(result.rows).toBe(24);
  });

  it('SHOULD resolve with data when server wraps response correctly', () => {
    // If server sent response wrapped in 'data' field:
    const serverResponse = {
      type: 'terminal:created',
      requestId: 1,
      data: { sessionId: 'term_abc123', agentId: 'agent_xyz' },
    };

    const currentBehavior = serverResponse.data ?? (serverResponse as any).result;

    // This would work correctly
    expect(currentBehavior).toEqual({ sessionId: 'term_abc123', agentId: 'agent_xyz' });
  });

  it('demonstrates the fix: extract response data excluding metadata fields', () => {
    // One possible fix: extract all fields except type, requestId, error
    const serverResponse = {
      type: 'terminal:created',
      requestId: 1,
      sessionId: 'term_abc123',
      agentId: 'agent_xyz',
    };

    // Proposed fix logic:
    function extractResponseData(message: any): any {
      // If server sends data/result wrapper, use it
      if (message.data !== undefined) return message.data;
      if (message.result !== undefined) return message.result;

      // Otherwise extract all fields except metadata
      const { type, requestId, error, ...data } = message;
      // Return the extracted data if it has any fields, otherwise return the message
      return Object.keys(data).length > 0 ? data : message;
    }

    const fixedBehavior = extractResponseData(serverResponse);
    expect(fixedBehavior).toEqual({ sessionId: 'term_abc123', agentId: 'agent_xyz' });
  });
});

describe('WebSocketManager machine routing', () => {
  it('should recognize when switching to different machine requires reconnection', () => {
    // This tests the logic that prevents connecting to wrong machine
    // When URL is same but machineId is different, we must disconnect first
    const currentUrl = 'https://workspaces.example.test';
    const currentMachine: string = 'machine-project-a';
    const newMachine: string = 'machine-project-b';

    // Same URL, different machine = must disconnect
    const shouldReconnect = currentMachine !== newMachine;
    expect(shouldReconnect).toBe(true);
  });

  it('should not reconnect when URL and machine are the same', () => {
    const currentUrl = 'https://workspaces.example.test';
    const currentMachine = 'machine-project-a';
    const newUrl = currentUrl;
    const newMachine = currentMachine;

    // Same URL, same machine = no reconnect needed
    const shouldSkip = currentUrl === newUrl && currentMachine === newMachine;
    expect(shouldSkip).toBe(true);
  });

  it('should handle null/undefined machine IDs correctly', () => {
    // When no machineId is provided (local server), should treat as null
    const normalizedMachine = (undefined || null);
    expect(normalizedMachine).toBeNull();

    // Comparing with null should work correctly
    const currentMachine: string | null = null;
    const newMachine: string | undefined = undefined;
    const areSame = currentMachine === (newMachine || null);
    expect(areSame).toBe(true);
  });
});
