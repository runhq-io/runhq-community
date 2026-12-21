import { describe, expect, it, vi } from 'vitest';
import { DictationService, normalizeDictationLanguage } from './DictationService.js';
import { ClaudeVoiceCredentials, CodexVoiceCredentials, type CodexVoiceAuth } from './coderVoiceCredentials.js';
import type { VoiceStream, VoiceStreamHandlers, VoiceStreamOptions } from './claudeVoiceStream.js';

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function claudeCreds(file: { accessToken: string; expiresAt: number } | null, onRefresh?: () => void) {
  let current = file;
  const refreshViaCli = vi.fn(async () => { onRefresh?.(); });
  const creds = new ClaudeVoiceCredentials({
    env: { HOME: '/home/u' },
    refreshViaCli,
    readFile: () => {
      if (!current) throw new Error('ENOENT');
      return JSON.stringify({ claudeAiOauth: current });
    },
    now: () => NOW,
  });
  return { creds, refreshViaCli, set: (next: typeof current) => { current = next; } };
}

function codexCreds(auth: CodexVoiceAuth | null, fileMode: string | null = 'chatgpt') {
  const readAuth = vi.fn(async () => auth);
  const creds = new CodexVoiceCredentials({
    env: { HOME: '/home/u' },
    readAuth,
    readFile: () => {
      if (fileMode === null) throw new Error('ENOENT');
      return JSON.stringify({ auth_mode: fileMode, tokens: { access_token: 'x' } });
    },
    now: () => NOW,
  });
  return { creds, readAuth };
}

/** A scripted upstream: each open is recorded; the test drives its handlers. */
function fakeUpstream() {
  const opened: Array<{ options: VoiceStreamOptions; handlers: VoiceStreamHandlers; sent: Buffer[]; finalized: boolean; closed: boolean }> = [];
  const openStream = (options: VoiceStreamOptions, handlers: VoiceStreamHandlers): VoiceStream => {
    const record = { options, handlers, sent: [] as Buffer[], finalized: false, closed: false };
    opened.push(record);
    return {
      send: (pcm) => { record.sent.push(pcm); },
      finalize: async () => { record.finalized = true; handlers.onClose(); },
      close: () => { record.closed = true; },
    };
  };
  return { opened, openStream };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('ClaudeVoiceCredentials', () => {
  it('hands out a current token without asking the CLI', async () => {
    const { creds, refreshViaCli } = claudeCreds({ accessToken: 'a', expiresAt: NOW + HOUR });
    expect(creds.has()).toBe(true);
    expect(await creds.token()).toBe('a');
    expect(refreshViaCli).not.toHaveBeenCalled();
  });

  it('lets the CLI refresh a token about to expire, once for concurrent askers', async () => {
    const c = claudeCreds({ accessToken: 'old', expiresAt: NOW + 60_000 }, () => c.set({ accessToken: 'new', expiresAt: NOW + 8 * HOUR }));
    expect(await Promise.all([c.creds.token(), c.creds.token()])).toEqual(['new', 'new']);
    expect(c.refreshViaCli).toHaveBeenCalledTimes(1);
  });

  it('never hands back the token the service just refused', async () => {
    const { creds, refreshViaCli } = claudeCreds({ accessToken: 'a', expiresAt: NOW + HOUR });
    expect(await creds.token('a')).toBeNull();
    expect(refreshViaCli).toHaveBeenCalledTimes(1);
  });

  it('has nothing without a claude.ai sign-in', async () => {
    const { creds } = claudeCreds(null);
    expect(creds.has()).toBe(false);
    expect(await creds.token()).toBeNull();
  });
});

describe('CodexVoiceCredentials', () => {
  const auth: CodexVoiceAuth = { accessToken: 't', accountId: 'acct', backendOrigin: 'https://chatgpt.com', expiresAt: NOW + 24 * HOUR };

  it('counts only a ChatGPT sign-in', () => {
    expect(codexCreds(auth, 'chatgpt').creds.has()).toBe(true);
    expect(codexCreds(auth, 'apikey').creds.has()).toBe(false);
    expect(codexCreds(auth, null).creds.has()).toBe(false);
  });

  it('asks codex once while the token has life, again when refused', async () => {
    const { creds, readAuth } = codexCreds(auth);
    await creds.auth();
    await creds.auth();
    expect(readAuth).toHaveBeenCalledTimes(1);
    await creds.auth(true);
    expect(readAuth).toHaveBeenCalledTimes(2);
  });
});

describe('DictationService.openClaude', () => {
  it('holds audio until the service answers, then sends it in order', async () => {
    const { creds } = claudeCreds({ accessToken: 'a', expiresAt: NOW + HOUR });
    const up = fakeUpstream();
    const service = new DictationService({ claude: creds, codex: codexCreds(null).creds, openStream: up.openStream });
    const events: string[] = [];
    const stream = service.openClaude({ language: 'en' }, {
      onReady: () => events.push('ready'),
      onTranscript: (t, f) => events.push(`${f}:${t}`),
      onError: (m) => events.push(`error:${m}`),
      onClose: () => events.push('close'),
    });
    stream.send(Buffer.from([1]));
    stream.send(Buffer.from([2]));
    await flush();
    expect(up.opened).toHaveLength(1);
    expect(up.opened[0].options).toMatchObject({ accessToken: 'a', language: 'en' });
    up.opened[0].handlers.onReady();
    stream.send(Buffer.from([3]));
    expect(up.opened[0].sent).toEqual([Buffer.from([1]), Buffer.from([2]), Buffer.from([3])]);
    expect(events).toEqual(['ready']);
  });

  it('a stop before the service answered still gets those words transcribed', async () => {
    const { creds } = claudeCreds({ accessToken: 'a', expiresAt: NOW + HOUR });
    const up = fakeUpstream();
    const service = new DictationService({ claude: creds, codex: codexCreds(null).creds, openStream: up.openStream });
    const onClose = vi.fn();
    const stream = service.openClaude({ language: 'en' }, { onReady: vi.fn(), onTranscript: vi.fn(), onError: vi.fn(), onClose });
    stream.send(Buffer.from([1]));
    const done = stream.finalize();
    await flush();
    up.opened[0].handlers.onReady();
    await done;
    expect(up.opened[0].sent).toEqual([Buffer.from([1])]);
    expect(up.opened[0].finalized).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a token refused at the handshake is replaced once by the CLI, silently', async () => {
    const c = claudeCreds({ accessToken: 'revoked', expiresAt: NOW + HOUR }, () => c.set({ accessToken: 'renewed', expiresAt: NOW + 8 * HOUR }));
    const up = fakeUpstream();
    const service = new DictationService({ claude: c.creds, codex: codexCreds(null).creds, openStream: up.openStream });
    const onError = vi.fn();
    service.openClaude({ language: 'en' }, { onReady: vi.fn(), onTranscript: vi.fn(), onError, onClose: vi.fn() });
    await flush();
    up.opened[0].handlers.onError('refused', { status: 401 });
    up.opened[0].handlers.onClose();
    await flush();
    expect(up.opened.map((o) => o.options.accessToken)).toEqual(['revoked', 'renewed']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a renewed token refused again asks for a new sign-in, not an HTTP status', async () => {
    const c = claudeCreds({ accessToken: 'revoked', expiresAt: NOW + HOUR }, () => c.set({ accessToken: 'renewed', expiresAt: NOW + 8 * HOUR }));
    const up = fakeUpstream();
    const service = new DictationService({ claude: c.creds, codex: codexCreds(null).creds, openStream: up.openStream });
    const errors: string[] = [];
    service.openClaude({ language: 'en' }, { onReady: vi.fn(), onTranscript: vi.fn(), onError: (m) => errors.push(m), onClose: vi.fn() });
    await flush();
    up.opened[0].handlers.onError('refused', { status: 401 });
    up.opened[0].handlers.onClose();
    await flush();
    up.opened[1].handlers.onError("Claude's speech service refused the connection (HTTP 401)", { status: 401 });
    up.opened[1].handlers.onClose();
    expect(errors).toEqual(['Claude refused the workspace sign-in for dictation. Sign in to Claude again.']);
    expect(up.opened).toHaveLength(2);
  });

  it('on the RunHQ pool, the stream is RunHQ’s relay, and a refused pool token is RunHQ’s refusal, not Claude’s', async () => {
    const creds = new ClaudeVoiceCredentials({ refreshViaCli: vi.fn(), gateway: () => ({ token: 'rhq_inf_x', baseUrl: 'https://gateway.example.com/api/inference/anthropic' }), readFile: () => { throw new Error('ENOENT'); } });
    const up = fakeUpstream();
    const service = new DictationService({ claude: creds, codex: codexCreds(null).creds, openStream: up.openStream });
    const errors: string[] = [];
    service.openClaude({ language: 'en' }, { onReady: vi.fn(), onTranscript: vi.fn(), onError: (m) => errors.push(m), onClose: vi.fn() });
    await flush();
    expect(up.opened[0].options).toMatchObject({ via: 'runhq', baseUrl: 'https://gateway.example.com/api/inference/anthropic' });
    up.opened[0].handlers.onError('refused', { status: 401 });
    up.opened[0].handlers.onClose();
    await flush();
    expect(errors).toEqual(['RunHQ refused this workspace’s RunHQ pool token for dictation.']);
  });

  it('on a Claude sign-in, the stream is Claude’s own', async () => {
    const up = fakeUpstream();
    const service = new DictationService({ claude: claudeCreds({ accessToken: 'a', expiresAt: NOW + HOUR }).creds, codex: codexCreds(null).creds, openStream: up.openStream });
    service.openClaude({ language: 'en' }, { onReady: vi.fn(), onTranscript: vi.fn(), onError: vi.fn(), onClose: vi.fn() });
    await flush();
    expect(up.opened[0].options.via).toBe('anthropic');
  });

  it('says so when there is no Claude sign-in', async () => {
    const service = new DictationService({ claude: claudeCreds(null).creds, codex: codexCreds(null).creds, openStream: fakeUpstream().openStream });
    const events: string[] = [];
    service.openClaude({ language: 'en' }, { onReady: vi.fn(), onTranscript: vi.fn(), onError: (m) => events.push(m), onClose: () => events.push('close') });
    await flush();
    expect(events).toEqual(['Claude is not signed in on this workspace.', 'close']);
  });
});

describe('DictationService.codexCall', () => {
  const auth: CodexVoiceAuth = { accessToken: 'tok', accountId: 'acct', backendOrigin: 'https://chatgpt.com', expiresAt: NOW + 24 * HOUR };

  it('opens a transcription-only session on the ChatGPT sign-in and returns the answer', async () => {
    const fetchImpl = vi.fn(async () => new Response('v=0 answer', { status: 201 }));
    const service = new DictationService({ claude: claudeCreds(null).creds, codex: codexCreds(auth).creds, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.codexCall('v=0 offer', { language: 'pt-BR' })).toEqual({ ok: true, sdp: 'v=0 answer' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/realtime/calls');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok', 'ChatGPT-Account-Id': 'acct', 'Content-Type': 'application/json' });
    const body = JSON.parse(init.body as string);
    expect(body.sdp).toBe('v=0 offer');
    expect(body.session.type).toBe('transcription');
    expect(body.session.audio.input.transcription).toEqual({ model: 'gpt-4o-transcribe', language: 'pt' });
  });

  it('asks codex for the credential again after a 401, once', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('v=0 answer', { status: 201 }));
    const codex = codexCreds(auth);
    const service = new DictationService({ claude: claudeCreds(null).creds, codex: codex.creds, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.codexCall('v=0 offer', { language: null })).toEqual({ ok: true, sdp: 'v=0 answer' });
    expect(codex.readAuth).toHaveBeenCalledTimes(2);
  });

  it('is a 409 without a ChatGPT sign-in', async () => {
    const service = new DictationService({ claude: claudeCreds(null).creds, codex: codexCreds(null).creds, fetchImpl: vi.fn() as unknown as typeof fetch });
    expect(await service.codexCall('v=0', { language: null })).toMatchObject({ ok: false, status: 409 });
  });
});

describe('normalizeDictationLanguage', () => {
  it('passes language tags and nothing else', () => {
    expect(normalizeDictationLanguage('en')).toBe('en');
    expect(normalizeDictationLanguage('pt-BR')).toBe('pt-BR');
    expect(normalizeDictationLanguage('en&x=1')).toBeNull();
    expect(normalizeDictationLanguage(7)).toBeNull();
  });
});
