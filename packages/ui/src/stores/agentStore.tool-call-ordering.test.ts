/**
 * Regression test: live-streamed tool-call chips must not jump to the TOP
 * of the chat when `loadConversation` re-merges them with the server's
 * persisted history.
 *
 * Repro: a workflow run's `run_workflow` and `route` tool calls fire as
 * `agent:tool-start` events on the global bus. `AgentRun` emits them but
 * never persists them, so they live in the conversation array with
 * `seq === undefined`. If `ToolAgentChat` remounts (or its `agentId`
 * effect runs a second time) while those rows are still in the store,
 * `loadConversation` fetches the persisted history (rows with `seq`) and
 * merges it with the in-memory rows.
 *
 * Before the fix, the merge comparator was "seq IS NULL DESC, seq,
 * createdAt" — mirroring the server SQL meant for legacy pre-M3 rows.
 * That dumped the seq-less LIVE rows to position 0, putting the tool
 * chips above every persisted message. Refreshing the page wiped the
 * live rows and made the bug seemingly "disappear."
 *
 * The fix sorts by `createdAt` (with `seq` as a tiebreaker). Streamed
 * rows have a newer `createdAt` than any persisted row, so they sort to
 * the back where they belong.
 */
import { describe, it, expect } from 'vitest';
import {
  mergeAndOrderAgentMessages,
  type AgentChatMessage,
} from './agentStore';

const ISO = (ms: number): string => new Date(ms).toISOString();

describe('mergeAndOrderAgentMessages — live tool-call chips stay at the bottom', () => {
  it('places live no-seq tool messages AFTER server seq messages', () => {
    // Server's persisted history: a user message and the agent's reply.
    const userPersistedAt = 1_700_000_000_000;
    const replyPersistedAt = userPersistedAt + 500;
    const serverMessages: AgentChatMessage[] = [
      {
        role: 'user',
        content: 'write blog post daily and post it to my wordpress site',
        createdAt: ISO(userPersistedAt),
        seq: 1,
        senderId: 'user-1',
        senderName: 'p2',
      },
      {
        role: 'assistant',
        content: 'I built the pipeline.',
        createdAt: ISO(replyPersistedAt),
        seq: 2,
        senderId: 'agent-x',
        senderName: 'agent',
      },
    ];

    // Live tool chips from a workflow run that started after the reply.
    // AgentRun broadcasts agent:tool-start for run_workflow + route; the
    // agentStore handler stamps createdAt = now at receive time.
    const streamedAt = replyPersistedAt + 5_000;
    const existingMessages: AgentChatMessage[] = [
      ...serverMessages, // still in the local store from a previous fetch
      {
        role: 'assistant',
        content: '',
        createdAt: ISO(streamedAt),
        toolName: 'run_workflow',
        senderId: 'agent-x',
        senderName: 'agent',
      },
      {
        role: 'assistant',
        content: '',
        createdAt: ISO(streamedAt + 10),
        toolName: 'route',
        senderId: 'agent-x',
        senderName: 'agent',
      },
    ];

    const merged = mergeAndOrderAgentMessages(serverMessages, existingMessages);

    // 4 rows total: 2 persisted + 2 live (the live rows aren't in the
    // serverContentSet because they have toolName + empty content).
    expect(merged).toHaveLength(4);

    // Order MUST be: user (seq=1) -> reply (seq=2) -> run_workflow ->
    // route. Before the fix this returned [run_workflow, route, user,
    // reply] because the seq-less rows sorted to the front.
    expect(merged[0]?.seq).toBe(1);
    expect(merged[0]?.role).toBe('user');
    expect(merged[1]?.seq).toBe(2);
    expect(merged[1]?.role).toBe('assistant');
    expect(merged[2]?.toolName).toBe('run_workflow');
    expect(merged[3]?.toolName).toBe('route');
  });

  it('keeps legacy pre-M3 null-seq rows at the front (older createdAt wins)', () => {
    // Legacy row from before the seq feature shipped. Its createdAt is
    // necessarily older than any sequenced row, so it still sorts first.
    const legacyAt = 1_600_000_000_000;
    const modernAt = 1_700_000_000_000;
    const serverMessages: AgentChatMessage[] = [
      {
        role: 'user',
        content: 'legacy ping',
        createdAt: ISO(legacyAt),
        // no seq
        senderId: 'user-1',
        senderName: 'p2',
      },
      {
        role: 'assistant',
        content: 'modern reply',
        createdAt: ISO(modernAt),
        seq: 5,
        senderId: 'agent-x',
        senderName: 'agent',
      },
    ];

    const merged = mergeAndOrderAgentMessages(serverMessages, []);
    expect(merged.map(m => m.content)).toEqual(['legacy ping', 'modern reply']);
  });

  it('interleaves workflow-event system messages by seq within server history', () => {
    // Workflow events arrive persisted (with seq) and need to interleave
    // with user/assistant prose in seq order. createdAt mirrors seq order
    // for server-persisted data.
    const t0 = 1_700_000_000_000;
    const serverMessages: AgentChatMessage[] = [
      { role: 'user',      content: 'go',         createdAt: ISO(t0 +   0), seq: 1, senderId: 'u', senderName: 'p2' },
      { role: 'assistant', content: 'running',    createdAt: ISO(t0 + 100), seq: 2, senderId: 'a', senderName: 'agent' },
      { role: 'system',    content: '▶ Run started', createdAt: ISO(t0 + 150), seq: 3, senderId: 'sys', senderName: 'workflow' },
      { role: 'system',    content: '✓ trigger',  createdAt: ISO(t0 + 200), seq: 4, senderId: 'sys', senderName: 'workflow' },
      { role: 'assistant', content: 'done',       createdAt: ISO(t0 + 250), seq: 5, senderId: 'a', senderName: 'agent' },
    ];

    const merged = mergeAndOrderAgentMessages(serverMessages, []);
    expect(merged.map(m => m.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('does not duplicate an optimistic row already mirrored in server messages', () => {
    const t0 = 1_700_000_000_000;
    // Optimistic copy still in the local store after the server echo
    // arrived (e.g. dedup is keyed on role+content+toolName).
    const optimistic: AgentChatMessage = {
      role: 'user',
      content: 'hello',
      createdAt: ISO(t0),
      senderId: 'local',
      senderName: 'You',
    };
    const serverEcho: AgentChatMessage = {
      role: 'user',
      content: 'hello',
      createdAt: ISO(t0 + 30),
      seq: 1,
      senderId: 'user-1',
      senderName: 'p2',
    };

    const merged = mergeAndOrderAgentMessages([serverEcho], [optimistic]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.seq).toBe(1);
  });

  // Operator transparency: a turn can call the same tool repeatedly (e.g. two
  // `graph_inspect` calls), so distinct tool-activity lines share empty
  // content + the same toolName. They are disambiguated by their persisted
  // id; the content-key fallback alone would collapse them into one.
  it('keeps distinct same-tool operator lines (different ids) and dedupes a live row against its server twin by id', () => {
    const base = 1_700_000_100_000;
    const liveA: AgentChatMessage = {
      id: 'msg_a', role: 'assistant', content: '', toolName: 'graph_inspect',
      createdAt: ISO(base), seq: 5, senderId: 'system:operator', senderName: 'Operator',
      metadata: { operatorTool: { turnId: 't', toolUseId: 'tuA', status: 'ok' }, toolName: 'graph_inspect' },
    };
    const liveB: AgentChatMessage = {
      id: 'msg_b', role: 'assistant', content: '', toolName: 'graph_inspect',
      createdAt: ISO(base + 100), seq: 6, senderId: 'system:operator', senderName: 'Operator',
      metadata: { operatorTool: { turnId: 't', toolUseId: 'tuB', status: 'ok' }, toolName: 'graph_inspect' },
    };
    // Server reload returns both persisted lines (same shape). The live copies
    // in `existing` carry the same ids → must dedupe, leaving exactly the two
    // server rows (not one collapsed, not four duplicated).
    const merged = mergeAndOrderAgentMessages([liveA, liveB], [liveA, liveB]);
    expect(merged).toHaveLength(2);
    expect(merged.map((m) => m.id)).toEqual(['msg_a', 'msg_b']);
  });
});
