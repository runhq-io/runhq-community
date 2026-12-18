import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../../config.js';
import { getWebhookBaseUrl, getWebhookUrl } from './utils.js';

describe('webhook base URL', () => {
  beforeEach(() => {
    vi.stubEnv('HOST', '127.0.0.1');
    vi.stubEnv('PORT', '4321');
    vi.stubEnv('WEBHOOK_BASE_URL', '');
    vi.stubEnv('PUBLIC_URL', '');
    vi.stubEnv('FLY_MACHINE_ID', '');
    resetConfig();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfig();
  });

  it('is localhost when nothing says where the server is reachable', () => {
    expect(getWebhookBaseUrl()).toBe('http://localhost:4321');
  });

  it('is the configured public URL', () => {
    vi.stubEnv('PUBLIC_URL', 'https://server.example.com/');
    resetConfig();
    expect(getWebhookBaseUrl()).toBe('https://server.example.com');
    expect(getWebhookUrl('slack', 'agent-1')).toBe('https://server.example.com/webhook/slack/agent-1');
  });

  it('prefers WEBHOOK_BASE_URL (a dev tunnel) over the public URL', () => {
    vi.stubEnv('PUBLIC_URL', 'https://server.example.com');
    vi.stubEnv('WEBHOOK_BASE_URL', 'https://tunnel.example.net');
    resetConfig();
    expect(getWebhookBaseUrl()).toBe('https://tunnel.example.net');
  });
});
