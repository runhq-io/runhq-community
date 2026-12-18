/**
 * A Codex chat on the RunHQ pool whose gateway token is refused, or whose pool
 * is at capacity (429 `usage_limit_reached`, held until there is room), against the
 * real `codex app-server` (no account needed: the "gateway" is local).
 *
 * The gateway answers 401 as the RunHQ pool's does until the token in
 * config.toml is the renewed one. The chat must say it is
 * refused (`sign-in-refused`), hold the turn, and run it once the token is
 * renewed, with no one signing in. Excluded from the default run
 * (`*.live.test.ts`); run it with
 *
 *   npx vitest run src/services/codexSessions/CodexChatSessionManager.gateway.live.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexChatSessionManager } from './CodexChatSessionManager.js';
import type { ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';
import { writeCodexGateway } from './codexGateway.js';

const CODEX = process.env.RUNHQ_CODEX_BIN || 'codex';
const hasCodex = spawnSync(CODEX, ['--version'], { encoding: 'utf8' }).status === 0;

/** A Responses stream saying `pong`, as ChatGPT's backend sends it (no content-type). */
function pong(res: http.ServerResponse): void {
  const send = (e: Record<string, unknown>) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.writeHead(200);
  const response = { id: 'resp_1', object: 'response', model: 'gpt-6-luna', status: 'in_progress', output: [] };
  send({ type: 'response.created', response });
  const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'pong', annotations: [] }] };
  send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
  send({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'pong' });
  send({ type: 'response.output_item.done', output_index: 0, item });
  send({ type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } });
  res.end();
}

describe.skipIf(!hasCodex)('Codex chat on the RunHQ pool — refused token', () => {
  let home: string;
  let work: string;
  let server: http.Server;
  let baseUrl: string;
  let validToken = 'rhq_inf_renewed';
  /** False: the pool's ChatGPT accounts are all at capacity (429 `usage_limit_reached`, as the pool's gateway says it). */
  let room = true;
  const seenTokens: string[] = [];
  const previousHome = process.env.CODEX_HOME;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gw-home-'));
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gw-work-'));
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        seenTokens.push(token);
        if (req.url !== '/v1/responses') {
          res.writeHead(404).end();
          return;
        }
        if (token !== validToken) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_api_key', code: 'invalid_api_key', message: 'This RunHQ pool token is not valid, or The RunHQ pool is not on for this server' } }));
          return;
        }
        if (!room) {
          const resetsAt = Math.floor(Date.now() / 1000) + 600;
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '600' });
          res.end(JSON.stringify({ error: { type: 'usage_limit_reached', code: 'usage_limit_reached', message: 'RunHQ pool’s ChatGPT accounts are at capacity.', resets_at: resetsAt, resets_in_seconds: 600 } }));
          return;
        }
        pong(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    process.env.CODEX_HOME = home;
  });

  afterAll(() => {
    server.close();
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  it('holds the refused turn, says so, and runs it on the renewed token', async () => {
    validToken = 'rhq_inf_renewed';
    writeCodexGateway(home, { baseUrl, token: 'rhq_inf_stale' });
    const manager = new CodexChatSessionManager({ codexBin: CODEX, idleShutdownMs: 0, loggedIn: () => true, onGateway: () => true });
    const events: ClaudeStreamEvent[] = [];
    const refused: string[] = [];
    manager.on('event', (_id: string, e: ClaudeStreamEvent) => events.push(e));
    manager.on('sign-in-refused', (id: string) => refused.push(id));

    const id = manager.createSession('agent_1', { cwd: work, model: 'gpt-6-luna', effort: 'low' });
    manager.write(id, 'Reply with just the word pong');

    await expect.poll(() => refused.length, { timeout: 120_000, interval: 250 }).toBe(1);
    const authEvent = events.find((e) => e.type === 'runhq:auth_required') as { message?: string } | undefined;
    expect(authEvent?.message).toMatch(/RunHQ pool/);

    // The workspace renews the token (RunhqInference.renewToken → 'codex', wired in server.ts).
    writeCodexGateway(home, { baseUrl, token: 'rhq_inf_renewed' });
    manager.providerChanged();
    expect(manager.retrySignInRefused()).toBe(1);

    await expect.poll(() => events.some((e) => e.type === 'result' && !(e as { is_error?: boolean }).is_error), { timeout: 120_000, interval: 250 }).toBe(true);
    expect(seenTokens).toContain('rhq_inf_stale');
    expect(seenTokens.at(-1)).toBe('rhq_inf_renewed');
    await manager.close(id, 'test over');
  }, 300_000);

  it('holds a turn refused for the pool\'s capacity, says so, and runs it once there is room', async () => {
    validToken = 'rhq_inf_renewed';
    room = false;
    writeCodexGateway(home, { baseUrl, token: validToken });
    const manager = new CodexChatSessionManager({ codexBin: CODEX, idleShutdownMs: 0, loggedIn: () => true, onGateway: () => true });
    const events: ClaudeStreamEvent[] = [];
    const limited: Array<string | null> = [];
    manager.on('event', (_id: string, e: ClaudeStreamEvent) => events.push(e));
    manager.on('usage-limited', (_id: string, notice: { model: string | null }) => limited.push(notice.model));

    const id = manager.createSession('agent_2', { cwd: work, model: 'gpt-6-luna', effort: 'low' });
    manager.write(id, 'Reply with just the word pong');

    await expect.poll(() => limited.length, { timeout: 120_000, interval: 250 }).toBe(1);
    expect(limited).toEqual(['gpt-6-luna']);
    expect(events.some((e) => e.type === 'runhq:usage_held')).toBe(true);

    // The pool has room (RunhqInference 'capacity' → retryUsageLimited, wired in server.ts).
    room = true;
    expect(manager.retryUsageLimited(Date.now(), 'gpt-6-luna')).toBe(1);
    await expect.poll(() => events.some((e) => e.type === 'result' && !(e as { is_error?: boolean }).is_error), { timeout: 120_000, interval: 250 }).toBe(true);
    await manager.close(id, 'test over');
  }, 300_000);
});
