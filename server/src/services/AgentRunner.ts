/**
 * Agent Runner - forwards prompts to the API service
 * The API handles Claude calls, usage tracking, and credit checking.
 */
import type { AgentService } from './AgentService.js';
import { ClaudeApiService } from './ClaudeApiService.js';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface Callbacks {
  onChunk: (agentId: string, chunk: string) => void;
  onMessage: (agentId: string, message: Message) => void;
  onDone: (agentId: string) => void;
  onError: (agentId: string, error: string) => void;
}

export class AgentRunner {
  private conversations = new Map<string, Message[]>();
  private running = new Set<string>();

  constructor(
    private apiUrl: string | null,
    private agentService: AgentService,
    private cb: Callbacks
  ) {}

  isConfigured(): boolean {
    return this.apiUrl !== null && this.apiUrl.length > 0;
  }

  getConversation(agentId: string): Message[] {
    // Check in-memory cache first
    let conv = this.conversations.get(agentId);
    if (conv) return conv;

    // Load from database, filtering out system-role rows (workflow status
    // events posted for chat-UI display only — they would be rejected by
    // the Anthropic Messages API, which only accepts user/assistant in its
    // messages array). See conversationFilter.ts for the cross-callsite helper.
    const dbMessages = this.agentService.getMessages(agentId);
    conv = dbMessages
      .filter((m): m is typeof m & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
      .map(m => ({ role: m.role, content: m.content }));
    this.conversations.set(agentId, conv);
    return conv;
  }

  async run(agentId: string, prompt: string, authToken?: string): Promise<void> {
    if (!this.apiUrl) {
      this.agentService.update(agentId, { error: 'API not configured' });
      this.cb.onError(agentId, 'API URL not configured');
      return;
    }

    if (this.running.has(agentId)) return;

    const agent = this.agentService.get(agentId);
    if (!agent) {
      this.cb.onError(agentId, 'Agent not found');
      return;
    }

    // Load existing conversation from database if not in memory. Filter
    // out system-role rows (workflow status events) before handing to
    // Claude's Messages API — see getConversation for rationale.
    let conv = this.conversations.get(agentId);
    if (!conv) {
      const dbMessages = this.agentService.getMessages(agentId);
      conv = dbMessages
        .filter((m): m is typeof m & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ role: m.role, content: m.content }));
      this.conversations.set(agentId, conv);
    }

    const userMsg: Message = { role: 'user', content: prompt };
    conv.push(userMsg);
    // Persist user message to database
    this.agentService.addMessage(agentId, 'user', prompt);
    this.cb.onMessage(agentId, userMsg);

    this.running.add(agentId);
    this.agentService.update(agentId, { lastSeen: new Date() });

    try {
      const system = `You are ${agent.name}. Be helpful and concise.`;

      // Route through ClaudeApiService so every /api/claude/tools request
      // goes through a single header-construction path (X-Server-Id plus
      // any context). We thread the agent identity so the admin /usage
      // page can attribute this call to the right agent.
      const claude = new ClaudeApiService(this.apiUrl, authToken);
      const result = await claude.callWithTools(
        {
          system,
          messages: conv.map(m => ({ role: m.role, content: m.content })),
          tools: [], // No tools for basic chat
          maxTokens: 4096,
        },
        {
          agentId,
          agentLabel: agent.name,
        },
      );

      // Extract text response
      const textContent = result.content.find(c => c.type === 'text');
      const responseText = (textContent as { text?: string } | undefined)?.text || '';

      // Send full response as a chunk (no streaming from API currently)
      this.cb.onChunk(agentId, responseText);

      const assistantMsg: Message = { role: 'assistant', content: responseText };
      conv.push(assistantMsg);
      // Persist assistant message to database
      this.agentService.addMessage(agentId, 'assistant', responseText);
      this.cb.onMessage(agentId, assistantMsg);

      // Agent done — ActivityMonitor will detect stall and assess outcome
      this.cb.onDone(agentId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.agentService.update(agentId, { error: msg });
      this.cb.onError(agentId, msg);
    } finally {
      this.running.delete(agentId);
    }
  }

  async resume(agentId: string, message: string, authToken?: string): Promise<void> {
    return this.run(agentId, message, authToken);
  }

  stop(agentId: string): void {
    this.running.delete(agentId);
    // Status is handled by ActivityMonitor.forceIdle()
  }

  clear(agentId: string): void {
    this.conversations.delete(agentId);
    this.agentService.clearConversation(agentId);
  }
}
