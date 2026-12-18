import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { CircuitBreaker, CircuitOpenError } from './CircuitBreaker.js';
import { retryWithBackoff, isRetryableError } from './utils.js';
import { verifyOpenAiLlmToken } from './openaiLlmToken.js';

/**
 * OpenAI Chat Completions API compatible adapter.
 * Translates OpenAI format to OpenClaw's native format for Vapi integration.
 *
 * Critical fix: Maintains full conversation context instead of just last message.
 */

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'function' | 'tool';
  content: string | null;
  name?: string;
  function_call?: unknown;
  tool_calls?: unknown;
}

interface OpenAIRequest {
  model: string;
  messages: OpenAIMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  stop?: string | string[];
  user?: string;
}

interface OpenAIResponse {
  id: string;
  object: 'chat.completion' | 'chat.completion.chunk';
  created: number;
  model: string;
  choices: {
    index: number;
    message?: { role: 'assistant'; content: string };
    delta?: { role?: 'assistant'; content?: string };
    finish_reason: 'stop' | 'length' | 'function_call' | 'tool_calls' | null;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// Circuit breaker for OpenClaw calls
const openClawCircuitBreakers = new Map<string, CircuitBreaker>();

function getCircuitBreaker(agentId: string): CircuitBreaker {
  let cb = openClawCircuitBreakers.get(agentId);
  if (!cb) {
    cb = new CircuitBreaker({
      failureThreshold: 5,
      resetTimeout: 30000,
      successThreshold: 2,
      timeout: 60000, // Voice needs longer timeout
      name: `OpenClaw:${agentId}`,
    });
    openClawCircuitBreakers.set(agentId, cb);
  }
  return cb;
}

/**
 * Create OpenAI-compatible adapter routes
 */
export function createOpenAIAdapter(
  getOpenClawUrl: (agentId: string) => string | null,
  /** This server's job-token secret: what an LLM URL's token is verified with (openaiLlmToken.ts). */
  secret: string | null = null,
): Hono {
  const app = new Hono();

  // GET /v1/models - List available models
  app.get('/v1/models', (c) => {
    return c.json({
      object: 'list',
      data: [
        {
          id: 'openclaw',
          object: 'model',
          created: Date.now(),
          owned_by: 'runhq',
        },
      ],
    });
  });

  // POST /v1/chat/completions - Main chat endpoint
  app.post('/v1/chat/completions', async (c) => {
    // Extract agent ID from query or header
    const agentId = c.req.query('agent_id') || c.req.header('X-Agent-Id');
    if (!agentId) {
      return c.json(
        { error: { message: 'agent_id required', type: 'invalid_request_error' } },
        400
      );
    }
    // Only a URL this server handed out for this agent (its token, in the query or as a bearer) drives it.
    const bearer = c.req.header('Authorization')?.startsWith('Bearer ') ? c.req.header('Authorization')!.slice(7) : null;
    if (!verifyOpenAiLlmToken(secret, agentId, c.req.query('token') ?? bearer)) {
      return c.json({ error: { message: 'Unauthorized', type: 'authentication_error' } }, 401);
    }

    const openclawUrl = getOpenClawUrl(agentId);
    if (!openclawUrl) {
      return c.json(
        { error: { message: 'Agent not running', type: 'invalid_request_error' } },
        503
      );
    }

    let body: OpenAIRequest;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } },
        400
      );
    }

    const { messages, stream, model } = body;

    // Extract conversation context
    // FIX: Instead of just using last user message, we build full context
    const conversationId = c.req.header('X-Conversation-Id') ||
                           c.req.header('X-Vapi-Call-Id') ||
                           `vapi_${Date.now()}`;

    // Build context from all messages for OpenClaw
    const context = buildConversationContext(messages);

    const circuitBreaker = getCircuitBreaker(agentId);

    if (stream) {
      return streamSSE(c, async (sseStream) => {
        try {
          await circuitBreaker.execute(async () => {
            const response = await fetch(`${openclawUrl}/api/chat/stream`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                message: context.lastUserMessage,
                conversationId,
                // Pass full context for better responses
                context: context.fullContext,
              }),
              signal: AbortSignal.timeout(60000),
            });

            if (!response.ok) {
              const error = await response.text().catch(() => 'Unknown error');
              await sseStream.writeSSE({
                data: JSON.stringify({
                  error: { message: `OpenClaw error: ${response.status} - ${error}` },
                }),
              });
              return;
            }

            const reader = response.body?.getReader();
            if (!reader) {
              throw new Error('No response body');
            }

            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                if (line.startsWith('data: ')) {
                  const data = line.slice(6);
                  if (data === '[DONE]') {
                    await sseStream.writeSSE({ data: '[DONE]' });
                    return;
                  }

                  try {
                    const parsed = JSON.parse(data);
                    if (parsed.type === 'text' || parsed.text) {
                      // Convert to OpenAI format
                      const chunk: OpenAIResponse = {
                        id: `chatcmpl-${Date.now()}`,
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: model || 'openclaw',
                        choices: [{
                          index: 0,
                          delta: { content: parsed.text || parsed.content },
                          finish_reason: null,
                        }],
                      };
                      await sseStream.writeSSE({ data: JSON.stringify(chunk) });
                    } else if (parsed.type === 'done' || parsed.done) {
                      const chunk: OpenAIResponse = {
                        id: `chatcmpl-${Date.now()}`,
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: model || 'openclaw',
                        choices: [{
                          index: 0,
                          delta: {},
                          finish_reason: 'stop',
                        }],
                      };
                      await sseStream.writeSSE({ data: JSON.stringify(chunk) });
                      await sseStream.writeSSE({ data: '[DONE]' });
                    }
                  } catch {
                    // Ignore parse errors
                  }
                }
              }
            }

            // Final done event if not already sent
            await sseStream.writeSSE({ data: '[DONE]' });
          });
        } catch (error) {
          console.error('[OpenAI Adapter] Stream error:', error);

          if (error instanceof CircuitOpenError) {
            await sseStream.writeSSE({
              data: JSON.stringify({
                error: { message: 'Service temporarily unavailable', type: 'service_unavailable' },
              }),
            });
          } else {
            await sseStream.writeSSE({
              data: JSON.stringify({
                error: { message: String(error), type: 'internal_error' },
              }),
            });
          }
        }
      });
    } else {
      // Non-streaming response
      try {
        const responseText = await circuitBreaker.execute(() =>
          retryWithBackoff(
            async () => {
              const response = await fetch(`${openclawUrl}/api/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  message: context.lastUserMessage,
                  conversationId,
                  context: context.fullContext,
                }),
                signal: AbortSignal.timeout(60000),
              });

              if (!response.ok) {
                const error = await response.text().catch(() => '');
                const err = new Error(`OpenClaw error: ${response.status}`) as Error & { status: number };
                err.status = response.status;
                throw err;
              }

              const data = await response.json();
              return data.response || data.content || data.text || '';
            },
            {
              maxRetries: 2,
              shouldRetry: isRetryableError,
            }
          )
        );

        const completion: OpenAIResponse = {
          id: `chatcmpl-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: model || 'openclaw',
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: responseText,
            },
            finish_reason: 'stop',
          }],
          usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
          },
        };

        return c.json(completion);
      } catch (error) {
        console.error('[OpenAI Adapter] Error:', error);

        if (error instanceof CircuitOpenError) {
          return c.json(
            { error: { message: 'Service temporarily unavailable', type: 'service_unavailable' } },
            503
          );
        }

        return c.json(
          { error: { message: String(error), type: 'internal_error' } },
          500
        );
      }
    }
  });

  return app;
}

/**
 * Build conversation context from OpenAI messages array.
 * Extracts system prompt, conversation history, and last user message.
 */
function buildConversationContext(messages: OpenAIMessage[]): {
  systemPrompt: string | null;
  lastUserMessage: string;
  fullContext: string;
} {
  let systemPrompt: string | null = null;
  const conversationHistory: string[] = [];
  let lastUserMessage = '';

  for (const msg of messages) {
    const content = msg.content || '';

    switch (msg.role) {
      case 'system':
        systemPrompt = content;
        break;
      case 'user':
        conversationHistory.push(`User: ${content}`);
        lastUserMessage = content;
        break;
      case 'assistant':
        conversationHistory.push(`Assistant: ${content}`);
        break;
      // Ignore function/tool messages for now
    }
  }

  // Build full context string for agents that don't maintain state
  const parts: string[] = [];
  if (systemPrompt) {
    parts.push(`System: ${systemPrompt}`);
  }
  if (conversationHistory.length > 0) {
    parts.push(conversationHistory.join('\n'));
  }

  return {
    systemPrompt,
    lastUserMessage: lastUserMessage || 'Hello',
    fullContext: parts.join('\n\n'),
  };
}

/**
 * Get circuit breaker stats for an agent
 */
export function getOpenClawCircuitBreakerStats(agentId: string) {
  const cb = openClawCircuitBreakers.get(agentId);
  return cb?.getStats() ?? null;
}

/**
 * Reset circuit breaker for an agent
 */
export function resetOpenClawCircuitBreaker(agentId: string): void {
  const cb = openClawCircuitBreakers.get(agentId);
  if (cb) {
    cb.forceState('CLOSED');
  }
}
