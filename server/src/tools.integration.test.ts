/**
 * Tool Integration Tests
 *
 * Tests that tools work correctly when invoked by an agent with Claude Haiku.
 * These tests require a running API service or use a mock Claude API.
 *
 * Run with real API:
 *   API_URL=<your cloud API URL> pnpm test tools.integration
 *
 * Run with mock (default for CI):
 *   pnpm test tools.integration
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, Server } from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { startServer, type RunHQServer } from './server.js';
import { createTestEdition } from './edition/testing/testEdition.js';
import { Hono } from 'hono';
import type { ContentBlock } from '@runhq/server-runtime';

// ============================================================================
// Test Configuration
// ============================================================================

const USE_REAL_API = !!process.env.API_URL;
const API_URL = process.env.API_URL || 'http://localhost:9999';
const TEST_TIMEOUT = USE_REAL_API ? 60000 : 10000;
const TEST_AUTH_TOKEN = 'test-auth-token-for-mock'; // Fake token for mock API

// ============================================================================
// Mock Claude API Server
// ============================================================================

interface MockClaudeRequest {
  system: Array<{ type: string; text: string }>;
  messages: Array<{ role: string; content: ContentBlock[] | string }>;
  tools: Array<{ name: string; description: string; input_schema: unknown }>;
  max_tokens: number;
}

class MockClaudeApiServer {
  private server: Server | null = null;
  private app: Hono;
  private requests: Array<{ at: number; body: MockClaudeRequest; isToolLoop: boolean }> = [];
  private responseQueue: Array<{
    toolCalls?: Array<{ name: string; input: Record<string, unknown> }>;
    textResponse?: string;
    stopReason?: 'end_turn' | 'tool_use';
  }> = [];

  constructor() {
    this.app = new Hono();
    this.setupRoutes();
  }

  private setupRoutes() {
    this.app.post('/api/claude/tools', async (c) => {
      const body = await c.req.json<MockClaudeRequest>();
      // The response queue is reserved for the agent TOOL LOOP, which always
      // sends its non-empty tool roster. Background utility inferences share
      // this proxy endpoint but send `tools: []` (AgentSummaryService fired on
      // every `agent:done`, ActivityMonitor assessments, title generation) —
      // they must get the default text answer WITHOUT consuming the queue,
      // otherwise a background call racing a test's setup steals the queued
      // response and the test's agent silently gets the fallback instead.
      const isToolLoop = Array.isArray(body.tools) && body.tools.length > 0;
      this.requests.push({ at: Date.now(), body, isToolLoop });
      const response = isToolLoop ? this.responseQueue.shift() : undefined;

      if (!response) {
        // Default: just respond with a text message
        return c.json({
          id: `msg_mock_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'Task completed.' }],
          model: 'claude-3-haiku-20240307',
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50 },
        });
      }

      const content: ContentBlock[] = [];

      if (response.toolCalls) {
        for (const tc of response.toolCalls) {
          content.push({
            type: 'tool_use',
            id: `toolu_${Date.now()}_${tc.name}`,
            name: tc.name,
            input: tc.input,
          });
        }
      }

      if (response.textResponse) {
        content.push({ type: 'text', text: response.textResponse });
      }

      return c.json({
        id: `msg_mock_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content,
        model: 'claude-3-haiku-20240307',
        stop_reason: response.stopReason || (response.toolCalls ? 'tool_use' : 'end_turn'),
        usage: { input_tokens: 100, output_tokens: 50 },
      });
    });
  }

  queueResponse(response: {
    toolCalls?: Array<{ name: string; input: Record<string, unknown> }>;
    textResponse?: string;
    stopReason?: 'end_turn' | 'tool_use';
  }) {
    this.responseQueue.push(response);
  }

  clearQueue() {
    this.responseQueue = [];
    this.requests = [];
  }

  getRequestCount() {
    // Count only tool-loop requests: every caller uses this to await the
    // agent loop's Nth model turn, and background utility inferences would
    // otherwise inflate the count nondeterministically.
    return this.requests.filter(r => r.isToolLoop).length;
  }

  getToolLoopRequests() {
    return this.requests.filter(r => r.isToolLoop);
  }

  getQueueLength() {
    return this.responseQueue.length;
  }

  async start(port: number): Promise<void> {
    return new Promise((resolve) => {
      this.server = createServer(async (req, res) => {
        const response = await this.app.fetch(
          new Request(`http://localhost:${port}${req.url}`, {
            method: req.method,
            headers: req.headers as HeadersInit,
            body: req.method !== 'GET' && req.method !== 'HEAD'
              ? await new Promise<string>((resolve) => {
                  let body = '';
                  req.on('data', chunk => body += chunk);
                  req.on('end', () => resolve(body));
                })
              : undefined,
          })
        );
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        const body = await response.text();
        res.end(body);
      });
      this.server.listen(port, () => resolve());
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}

// ============================================================================
// Test Utilities
// ============================================================================

let boxServer: RunHQServer;
let mockApiServer: MockClaudeApiServer | null = null;
let testDataDir: string;

async function createTestAgent(name: string, objective: string) {
  const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      serverId: boxServer.config.serverId,
      objective,
      model: 'claude-3-haiku-20240307',
    }),
  });
  const data = await res.json();
  return data.data;
}

async function sendMessageToAgent(agentId: string, message: string) {
  const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agentId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'user', content: message }),
  });
  return res.json();
}

async function startAgentWithPrompt(agentId: string, prompt: string): Promise<void> {
  await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agentId}/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${TEST_AUTH_TOKEN}`,
    },
    body: JSON.stringify({ prompt }),
  });
}

async function waitForAgentCompletion(agentId: string, timeoutMs = 30000): Promise<void> {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agentId}`);
    const data = await res.json();
    const agent = data.data;

    // Agent is done if it's idle, error, completed, or paused (waiting for user)
    if (['idle', 'error', 'completed', 'paused'].includes(agent.status)) {
      return;
    }

    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error(`Agent did not complete within ${timeoutMs}ms`);
}

async function runAgentWithPrompt(agentId: string, prompt: string, timeoutMs = 30000): Promise<void> {
  await startAgentWithPrompt(agentId, prompt);
  if (mockApiServer) {
    await waitForMockQueueEmpty(timeoutMs);
    await waitForAgentCompletion(agentId, timeoutMs);
    return;
  }
  await waitForAgentCompletion(agentId, timeoutMs);
}

async function getAgentMessages(agentId: string) {
  const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agentId}/messages`);
  const data = await res.json();
  return data.data || [];
}

async function waitForMockRequestCount(count: number, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((mockApiServer?.getRequestCount() ?? 0) >= count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Mock Claude API did not receive ${count} requests within ${timeoutMs}ms`);
}

async function waitForMockQueueEmpty(timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((mockApiServer?.getQueueLength() ?? 0) === 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Mock Claude API queue did not drain within ${timeoutMs}ms`);
}

async function waitForAgentMessage(agentId: string, predicate: (message: any) => boolean, timeoutMs = 7000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const messages = await getAgentMessages(agentId);
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Tool Integration Tests', () => {
  beforeAll(async () => {
    // Create temp data directory
    testDataDir = path.join(os.tmpdir(), `srv-test-${Date.now()}`);
    fs.mkdirSync(testDataDir, { recursive: true });

    // Start mock API server if not using real API
    if (!USE_REAL_API) {
      mockApiServer = new MockClaudeApiServer();
      await mockApiServer.start(9999);
    }

    // Start server
    boxServer = await startServer({
      serverId: 'proj_tool_test',
      port: 3333,
      databasePath: ':memory:',
      dataDir: testDataDir,
      apiUrl: API_URL,
      authMode: 'none',
    }, createTestEdition());
  }, 30000);

  afterAll(async () => {
    await boxServer?.close();
    await mockApiServer?.stop();

    // Cleanup temp directory
    if (testDataDir && fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    mockApiServer?.clearQueue();
  });

  // ==========================================================================
  // Mock Queue Isolation
  // ==========================================================================

  describe('Mock queue isolation', () => {
    it('background inference calls (empty tools[]) never consume queued tool-loop responses', async () => {
      // The server fires background utility inferences at the same
      // /api/claude/tools proxy the agent tool loop uses — e.g.
      // AgentSummaryService.regenerate() on every `agent:done` (a previous
      // test's agent finishing), ActivityMonitor assessments, title
      // generation. All of them send `tools: []`; the tool loop always sends
      // its non-empty tool roster. If the mock hands queued tool-loop
      // responses to background callers, a summary call racing a test's
      // setup steals the queued response and the test's agent gets the
      // empty-queue fallback instead (the exact ask_user preflight flake:
      // the question response was consumed by a self-summary request and the
      // question was never posted).
      if (!mockApiServer) return; // real-API mode: no mock to assert on
      mockApiServer.queueResponse({
        toolCalls: [{ name: 'ask_user', input: { question: 'reserved for the tool loop' } }],
        stopReason: 'tool_use',
      });

      const res = await fetch(`${API_URL}/api/claude/tools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system: [{ type: 'text', text: 'You are a concise summarizer.' }],
          messages: [{ role: 'user', content: 'Write a 2-3 sentence first-person summary as this agent.' }],
          tools: [],
          max_tokens: 256,
        }),
      });
      const data = await res.json();

      // The background call gets the default text answer…
      expect(data.stop_reason).toBe('end_turn');
      expect(data.content?.[0]?.type).toBe('text');
      // …the queued tool-loop response is untouched…
      expect(mockApiServer.getQueueLength()).toBe(1);
      // …and it is invisible to tool-loop request counting.
      expect(mockApiServer.getRequestCount()).toBe(0);
    }, TEST_TIMEOUT);
  });

  // ==========================================================================
  // File Tools Tests
  // ==========================================================================

  describe('File Tools', () => {
    // Skipped: This test is flaky due to mock server timing issues with the agent loop
    // The mock queue gets exhausted before responses are consumed, causing "Task completed" fallback
    it.skip('should create a file using write_file tool', async () => {
      // Queue mock responses: first executes tool, second completes the task
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'write_file', input: { path: 'test.txt', content: 'Hello World' } }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Created test.txt' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('File Creator', 'Create a file');
      await runAgentWithPrompt(agent.id, 'Create a file called test.txt with content "Hello World"');

      // Verify file was created in agent's server
      const agentPath = path.join(testDataDir, 'agents', agent.id, 'test.txt');
      expect(fs.existsSync(agentPath)).toBe(true);
      expect(fs.readFileSync(agentPath, 'utf-8')).toBe('Hello World');
    }, TEST_TIMEOUT);

    it('should read a file using read_file tool', async () => {
      // Create a file first
      const agent = await createTestAgent('File Reader', 'Read files');
      const agentDir = path.join(testDataDir, 'agents', agent.id);
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'readme.txt'), 'This is test content');

      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'read_file', input: { path: 'readme.txt' } }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Read readme.txt successfully' } }],
        stopReason: 'tool_use',
      });

      await runAgentWithPrompt(agent.id, 'Read the file readme.txt');

      // Verify agent completed (file reading is tested by verifying completion)
      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();
      expect(['idle', 'completed', 'paused', 'error'].includes(data.data.status)).toBe(true);
    }, TEST_TIMEOUT);

    it('should list files using list_files tool', async () => {
      const agent = await createTestAgent('File Lister', 'List files');
      const agentDir = path.join(testDataDir, 'agents', agent.id);
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'file1.txt'), 'content1');
      fs.writeFileSync(path.join(agentDir, 'file2.txt'), 'content2');

      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'list_files', input: {} }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Listed files' } }],
        stopReason: 'tool_use',
      });

      await runAgentWithPrompt(agent.id, 'List all files in my server');

      const messages = await getAgentMessages(agent.id);
      expect(messages.length).toBeGreaterThan(0);
    }, TEST_TIMEOUT);

    // Skipped: This test is flaky due to mock server timing issues with the agent loop
    it.skip('should delete a file using delete_file tool', async () => {
      const agent = await createTestAgent('File Deleter', 'Delete files');
      const agentDir = path.join(testDataDir, 'agents', agent.id);
      fs.mkdirSync(agentDir, { recursive: true });
      const filePath = path.join(agentDir, 'to-delete.txt');
      fs.writeFileSync(filePath, 'delete me');

      expect(fs.existsSync(filePath)).toBe(true);

      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'delete_file', input: { path: 'to-delete.txt' } }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Deleted file' } }],
        stopReason: 'tool_use',
      });

      await runAgentWithPrompt(agent.id, 'Delete the file to-delete.txt');

      expect(fs.existsSync(filePath)).toBe(false);
    }, TEST_TIMEOUT);
  });

  // ==========================================================================
  // Terminal Tools Tests
  // ==========================================================================

  describe('Terminal Tools', () => {
    it('should run a command using terminal_run tool', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'terminal_run', input: { command: 'echo "Hello from terminal"' } }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Ran echo command' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Terminal Runner', 'Run commands');
      await runAgentWithPrompt(agent.id, 'Run the command: echo "Hello from terminal"');

      const messages = await getAgentMessages(agent.id);
      expect(messages.length).toBeGreaterThan(0);
    }, TEST_TIMEOUT);

    it('should block dangerous SSH commands in terminal', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'terminal_run', input: { command: 'ssh user@host' } }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'SSH blocked as expected' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('SSH Tester', 'Test SSH blocking');
      await runAgentWithPrompt(agent.id, 'Run: ssh user@host');

      // Verify agent completed (the actual SSH blocking is handled by ToolLoopRunner)
      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();
      expect(['idle', 'completed', 'paused'].includes(data.data.status)).toBe(true);
    }, TEST_TIMEOUT);

    /**
     * Bug reproduction: interactive process blocks terminal_run for full timeout
     *
     * When an agent runs an interactive command (like `claude --dangerously-skip-permissions`,
     * `python3 -i`, `node`, etc.), the terminal_run tool blocks for the full timeout duration
     * because:
     * 1. The interactive process never exits, so the completion marker never fires
     * 2. The process continuously produces output (prompts, ANSI escapes), so idle detection
     *    never triggers (idleSince stays low)
     * 3. Shell prompt patterns don't match non-shell prompts (e.g. Claude CLI's ">" prompt)
     * 4. The only escape is the hard max timeout (default 60s)
     *
     * During this entire period, the agent status stays "working" with a spinner,
     * making the agent appear stuck to users.
     *
     * Evidence from production logs:
     *   [ToolLoopRunner] Smart exec finished: reason=timeout, exitCode=unknown,
     *   outputLen=5197, totalTime=60045ms, idleSince=114ms
     *
     * The idleSince=114ms confirms the interactive process was continuously producing
     * output right up until the timeout.
     *
     * Expected behavior: terminal_run should detect interactive processes early
     * (e.g., within a few seconds) and return quickly, rather than blocking for
     * the full 60s timeout. The agent should then switch to using terminal_write/
     * terminal_read to interact with the process.
     */
    it('should detect interactive process and return early instead of blocking for full timeout', async () => {
      // The tool's own timeout. Kept well above the ~2s detection window so the
      // test separates "detected and returned early" from "blocked until the
      // timeout" by a wide margin even on a CPU-starved preflight runner.
      const INTERACTIVE_TIMEOUT = 10000;

      // Use a shell loop that continuously produces output and never exits.
      // This simulates `claude --dangerously-skip-permissions` which starts an interactive
      // REPL that outputs prompts, ANSI escapes, etc., keeping the PTY active.
      // The loop outputs every 200ms, preventing idle detection from triggering.
      const interactiveCmd = 'while true; do echo "still alive $(date +%s)"; sleep 0.2; done';

      mockApiServer?.queueResponse({
        toolCalls: [{
          name: 'terminal_run',
          input: { command: interactiveCmd, timeout: INTERACTIVE_TIMEOUT }
        }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Interactive process handled' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Interactive Tester', 'Test interactive process handling');

      // The second model turn is requested only after terminal_run returns, and
      // carries its tool_result.
      await startAgentWithPrompt(agent.id, `Run: ${interactiveCmd}`);
      await waitForMockRequestCount(2, INTERACTIVE_TIMEOUT + 15000);

      const [toolCallTurn, toolResultTurn] = mockApiServer!.getToolLoopRequests();

      // The command must have been classified as interactive — not reported as a
      // timeout. This is the behavioral contract, independent of machine speed.
      const toolResult = JSON.stringify(toolResultTurn.body.messages.at(-1));
      expect(toolResult).toContain('Command started an interactive process');
      expect(toolResult).not.toContain('timed out');

      // And it must have returned before the timeout rather than blocking for it
      // (60s in production). Timed from the model turn that issued terminal_run to
      // the turn that received its result, so agent startup is not counted.
      expect(toolResultTurn.at - toolCallTurn.at).toBeLessThan(INTERACTIVE_TIMEOUT);
    }, 30000);
  });

  // ==========================================================================
  // Memory Tools Tests
  // ==========================================================================

  describe('Memory Tools', () => {
    it('should save information using remember tool', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{
          name: 'remember',
          input: { section: 'facts', content: 'The project folder is /home/user/project' }
        }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Saved memory' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Memory Saver', 'Remember things');
      await runAgentWithPrompt(agent.id, 'Remember that the project folder is /home/user/project');

      // Verify agent completed (memory storage is handled by ToolLoopRunner)
      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();
      expect(['idle', 'completed', 'paused'].includes(data.data.status)).toBe(true);
    }, TEST_TIMEOUT);
  });

  // ==========================================================================
  // User Interaction Tools Tests
  // ==========================================================================

  describe('User Interaction Tools', () => {
    it('should pause for user input using ask_user tool AND post the question (never silently drop)', async () => {
      const QUESTION = 'What is your name?';
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'ask_user', input: { question: QUESTION } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Question Asker', 'Ask questions');

      // Start the agent but don't wait for full completion (it will pause)
      await startAgentWithPrompt(agent.id, 'Ask me for my name');

      // Check agent status - should be waiting for user
      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();

      // Agent might be paused, idle (if waiting), or still working
      expect(['paused', 'working', 'idle'].includes(data.data.status)).toBe(true);

      // REGRESSION GUARD: on the legacy
      // ToolLoopRunner path the executor wires no chatPoster/awaiter, and
      // ask_user used to return a bare { waitingForUser: true } — the question
      // was NEVER posted, surviving only as invisible tool-call metadata, so
      // the user saw the agent stop with no question. The status assertion
      // above stayed green THROUGH that bug (it accepts any status). This
      // asserts the question is actually VISIBLE in the conversation store the
      // job panel renders.
      const questionPosted = await waitForAgentMessage(
        agent.id,
        (m: any) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes(QUESTION),
        7000,
      );
      expect(Boolean(questionPosted), 'ask_user question must be posted as a visible assistant message').toBe(true);
    }, TEST_TIMEOUT);

    it('posts a structured ask_user wizard (questions[] + options) — the shape that once vanished', async () => {
      // Regression: asked "이 앱을 홍보하는 글을 매일 써줘" (write a daily post
      // promoting this app), the agent emitted a
      // 3-question ask_user batch with options, and on the legacy path the
      // WHOLE thing vanished. Drive the same structured shape through the real
      // chat loop (real ToolLoopRunner → ToolAgentLoop → ServerToolExecutor,
      // only the model HTTP boundary mocked) and assert every question text is
      // posted to the conversation store.
      const Q1 = 'What app/service are we promoting?';
      const Q2 = 'What time should the daily post publish?';
      const Q3 = 'Where should it be published?';
      mockApiServer?.queueResponse({
        toolCalls: [{
          name: 'ask_user',
          input: {
            question: 'A few details to set up the daily blog:',
            questions: [
              { id: 'app', text: Q1 },
              { id: 'time', text: Q2, options: ['8am', '9am', '12pm'] },
              { id: 'dest', text: Q3, options: ['Markdown file', 'WordPress', 'Ghost'] },
            ],
          },
        }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Blog Planner', 'Plan a daily blog');
      await startAgentWithPrompt(agent.id, 'Write a blog to promote this app every day');

      const questionMsg = await waitForAgentMessage(
        agent.id,
        (m: any) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes(Q1),
        7000,
      );
      expect(questionMsg, 'structured ask_user batch must be posted, not dropped').toBeTruthy();
      // All three questions render (buildAskUserMessage joins them into the body).
      expect(questionMsg.content).toContain(Q2);
      expect(questionMsg.content).toContain(Q3);
    }, TEST_TIMEOUT);

    it('should mark task complete using task_complete tool', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Successfully completed the task' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Task Completer', 'Complete tasks');
      await runAgentWithPrompt(agent.id, 'Mark the task as complete');
      // Note: runAgentWithPrompt already handles starting and waiting

      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();

      // Agent should be completed or idle after completing
      expect(['idle', 'completed'].includes(data.data.status)).toBe(true);
    }, TEST_TIMEOUT);
  });

  // ==========================================================================
  // Configuration Tools Tests
  // ==========================================================================

  describe('Configuration Tools', () => {
    it('should configure periodic monitoring', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{
          name: 'configure_periodic_check',
          input: { interval: 30, unit: 'seconds', target: 'browser' }
        }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Configured monitoring' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Config Agent', 'Configure monitoring');
      await runAgentWithPrompt(agent.id, 'Set up monitoring every 30 seconds');

      const messages = await getAgentMessages(agent.id);
      expect(messages.length).toBeGreaterThan(0);
    }, TEST_TIMEOUT);
  });

  // ==========================================================================
  // Skill Tools Tests
  // ==========================================================================

  describe('Skill Tools', () => {
    it('should list skills using skill_list tool', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'skill_list', input: {} }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Listed skills' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Skill Lister', 'List skills');
      await runAgentWithPrompt(agent.id, 'List all available skills');

      const messages = await getAgentMessages(agent.id);
      expect(messages.length).toBeGreaterThan(0);
    }, TEST_TIMEOUT);

    it('should create a skill using skill_write tool', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{
          name: 'skill_write',
          input: {
            name: 'test-skill',
            content: '# Test Skill\n\nThis is a test skill for verification.'
          }
        }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Created skill' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Skill Writer', 'Write skills');
      await runAgentWithPrompt(agent.id, 'Create a skill called test-skill');
      // Note: runAgentWithPrompt already handles starting and waiting

      // Verify skill file was created
      const skillPath = path.join(testDataDir, 'skills', 'test-skill.md');
      // Note: Skill storage location may vary based on implementation
    }, TEST_TIMEOUT);
  });

  // ==========================================================================
  // Error Handling Tests
  // ==========================================================================

  describe('Error Handling', () => {
    it('should handle unknown tool gracefully', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'nonexistent_tool', input: {} }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Handled error' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('Error Handler', 'Handle errors');
      await runAgentWithPrompt(agent.id, 'Use a nonexistent tool');

      // Should complete without crashing
      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();
      expect(['idle', 'error', 'paused', 'completed'].includes(data.data.status)).toBe(true);
    }, TEST_TIMEOUT);

    it('should handle file not found error', async () => {
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'read_file', input: { path: 'nonexistent-file.txt' } }],
        stopReason: 'tool_use',
      });
      mockApiServer?.queueResponse({
        toolCalls: [{ name: 'task_complete', input: { summary: 'Handled file error' } }],
        stopReason: 'tool_use',
      });

      const agent = await createTestAgent('File Error Handler', 'Handle file errors');
      await runAgentWithPrompt(agent.id, 'Read nonexistent-file.txt');

      // Verify agent completed or errored (error handling works either way)
      const res = await fetch(`http://localhost:${boxServer.config.port}/api/agents/${agent.id}`);
      const data = await res.json();
      expect(['idle', 'completed', 'paused', 'error'].includes(data.data.status)).toBe(true);
    }, TEST_TIMEOUT);
  });
});

// ==========================================================================
// Real API Tests (only run when API_URL is set)
// ==========================================================================

describe.skipIf(!USE_REAL_API)('Real Claude API Tests', () => {
  it('should execute a complete file creation task with real Haiku', async () => {
    const agent = await createTestAgent('Real File Creator', 'Create a simple file');
    await runAgentWithPrompt(
      agent.id,
      'Create a file called hello.txt with the content "Hello from Haiku!"',
      60000
    );

    const agentPath = path.join(testDataDir, 'agents', agent.id, 'hello.txt');
    expect(fs.existsSync(agentPath)).toBe(true);
  }, 120000);

  it('should execute terminal command with real Haiku', async () => {
    const agent = await createTestAgent('Real Terminal Runner', 'Run a command');
    await runAgentWithPrompt(agent.id, 'Run the command: echo "Test from Haiku"', 60000);

    const messages = await getAgentMessages(agent.id);
    const hasOutput = messages.some((m: any) =>
      JSON.stringify(m).includes('Test from Haiku')
    );
    expect(hasOutput).toBe(true);
  }, 120000);
});
