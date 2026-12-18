/**
 * Community's default preview domain: `localhost` when the server is served on
 * this computer only, decided at config load; nothing for the cloud, and
 * nothing when a public hostname means `*.localhost` would be the visitor's
 * own computer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, parsePublishedAt, resetConfig } from '../../config.js';
import { communityDefaultPreviewDomain, previewNotice } from './previewDomain.js';
import { isLoopbackPreviewDomain, loopbackPreviewOriginFor, loopbackPreviewOriginOf, previewCookieDomain } from '../../http/preview-host.js';
import { buildPreviewTokenSetCookie } from '../../http/preview-proxy.js';

describe('Community default preview domain (loadConfig)', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = { ...originalEnv };
    for (const key of ['HOST', 'AUTH_MODE', 'PREVIEW_DOMAIN', 'RUNHQ_PUBLIC_HOSTNAME', 'RUNHQ_TRUST_PROXY_TLS', 'TLS_CERT_FILE', 'TLS_KEY_FILE', 'PORT', 'RUNHQ_PUBLISHED_AT']) {
      delete process.env[key];
    }
    resetConfig();
  });
  afterEach(() => {
    process.env = originalEnv;
    resetConfig();
  });

  const community = () => loadConfig({ defaultAuthMode: 'local', defaultPreviewDomain: communityDefaultPreviewDomain });

  it('is localhost on this computer, with previews at <port>-local.localhost:<server port>', () => {
    process.env.PORT = '3001';
    const config = community();
    expect(config.previewDomain).toBe('localhost');
    const origin = loopbackPreviewOriginOf(config);
    expect(origin).toEqual({ protocol: 'http:', machineLabel: 'local', domain: 'localhost', port: 3001 });
    expect(loopbackPreviewOriginFor(origin!, 5173)).toBe('http://5173-local.localhost:3001');
    expect(previewNotice(config)).toContain('http://<port>-local.localhost:3001');
  });

  it('is none under a public hostname, and says to set PREVIEW_DOMAIN', () => {
    process.env.RUNHQ_PUBLIC_HOSTNAME = 'runhq.example.com';
    process.env.RUNHQ_TRUST_PROXY_TLS = '1';
    const config = community();
    expect(config.previewDomain).toBeNull();
    expect(previewNotice(config)).toMatch(/Previews are off: served as runhq\.example\.com.*PREVIEW_DOMAIN/);
  });

  it('yields to PREVIEW_DOMAIN, and an empty one turns previews off', () => {
    process.env.PREVIEW_DOMAIN = 'preview.example.com';
    expect(community().previewDomain).toBe('preview.example.com');
    process.env.PREVIEW_DOMAIN = '';
    expect(community().previewDomain).toBe('');
  });

  it('in a container published on the host loopback (RUNHQ_PUBLISHED_AT): listens on 0.0.0.0, previews use the published port', () => {
    process.env.HOST = '0.0.0.0';
    process.env.PORT = '3001';
    expect(() => community()).toThrow(/can't listen on HOST=0\.0\.0\.0 without TLS.*RUNHQ_PUBLISHED_AT/);
    process.env.RUNHQ_PUBLISHED_AT = '127.0.0.1:8080';
    const config = community();
    expect(config.host).toBe('0.0.0.0');
    expect(config.local?.publishedAt).toEqual({ host: '127.0.0.1', port: 8080 });
    expect(loopbackPreviewOriginOf(config)?.port).toBe(8080);
  });

  it('takes only a loopback host:port for RUNHQ_PUBLISHED_AT', () => {
    expect(parsePublishedAt(null)).toBeNull();
    expect(parsePublishedAt('')).toBeNull();
    expect(parsePublishedAt('localhost:3001')).toEqual({ host: 'localhost', port: 3001 });
    expect(parsePublishedAt('[::1]:3001')).toEqual({ host: '[::1]', port: 3001 });
    for (const bad of ['0.0.0.0:3001', '192.168.1.20:3001', 'runhq.example.com:443']) {
      expect(() => parsePublishedAt(bad), bad).toThrow(/must be a loopback address/);
    }
    for (const bad of ['127.0.0.1', '127.0.0.1:0', '127.0.0.1:70000', 'http://127.0.0.1:3001']) {
      expect(() => parsePublishedAt(bad), bad).toThrow(/must be host:port/);
    }
  });

  it('leaves the cloud entry point as it was: no default', () => {
    expect(loadConfig().previewDomain).toBeNull();
    process.env.AUTH_MODE = 'local';
    expect(loadConfig().previewDomain).toBeNull();
  });
});

describe('loopback preview domains (http/preview-host.ts)', () => {
  it('knows localhost names, and nothing else', () => {
    expect(isLoopbackPreviewDomain('localhost')).toBe(true);
    expect(isLoopbackPreviewDomain('runhq.localhost')).toBe(true);
    expect(isLoopbackPreviewDomain('LOCALHOST.')).toBe(true);
    expect(isLoopbackPreviewDomain('preview.example.com')).toBe(false);
    expect(isLoopbackPreviewDomain('localhost.example.com')).toBe(false);
    expect(isLoopbackPreviewDomain('notlocalhost')).toBe(false);
    expect(isLoopbackPreviewDomain(null)).toBe(false);
  });

  it('sets host-only preview cookies under a loopback domain (browsers refuse Domain=localhost); the cloud keeps Domain', () => {
    expect(previewCookieDomain('localhost')).toBeNull();
    expect(previewCookieDomain('preview.example.com')).toBe('preview.example.com');
    const loopback = buildPreviewTokenSetCookie({ token: 't', maxAgeSeconds: 60, insecure: true, cookieDomain: previewCookieDomain('localhost'), scope: 'local' });
    expect(loopback).not.toMatch(/domain=/i);
    const edge = buildPreviewTokenSetCookie({ token: 't', maxAgeSeconds: 60, insecure: false, cookieDomain: previewCookieDomain('preview.example.com'), scope: 'm' });
    expect(edge).toContain('Domain=.preview.example.com');
  });

  it('has no loopback origin for an edge-fronted domain, and https when the server serves TLS', () => {
    expect(loopbackPreviewOriginOf({ previewDomain: 'preview.example.com', port: 61987 })).toBeNull();
    expect(loopbackPreviewOriginOf({ previewDomain: null, port: 3001 })).toBeNull();
    const tls = { publicHostname: null, trustProxyTls: false, tls: { certFile: 'c', keyFile: 'k' }, webDist: '' };
    expect(loopbackPreviewOriginOf({ previewDomain: 'localhost', port: 3443, local: tls })?.protocol).toBe('https:');
  });
});
