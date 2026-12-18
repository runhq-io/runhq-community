import { describe, expect, it } from 'vitest';
import { buildPreviewUrl, normalizePreviewUrlInput, parsePreviewPort, withQueryParam, type PreviewAddressing } from './previewUrl';

describe('normalizePreviewUrlInput', () => {
  it('keeps explicit schemes unchanged', () => {
    expect(normalizePreviewUrlInput('https://discord.gg/xyz')).toBe('https://discord.gg/xyz');
    expect(normalizePreviewUrlInput('http://localhost:3000')).toBe('http://localhost:3000');
  });

  it('defaults to https for public hosts', () => {
    expect(normalizePreviewUrlInput('discord.gg/xyz')).toBe('https://discord.gg/xyz');
    expect(normalizePreviewUrlInput('example.com')).toBe('https://example.com');
  });

  it('defaults to http for local and private hosts', () => {
    expect(normalizePreviewUrlInput('3000')).toBe('http://localhost:3000');
    expect(normalizePreviewUrlInput('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizePreviewUrlInput('127.0.0.1:8080/path')).toBe('http://127.0.0.1:8080/path');
    expect(normalizePreviewUrlInput('192.168.1.40:4173')).toBe('http://192.168.1.40:4173');
  });
});

describe('parsePreviewPort', () => {
  it('extracts port from localhost URL', () => {
    expect(parsePreviewPort('http://localhost:3000/path')).toEqual({ port: 3000, path: '/path' });
  });

  it('extracts port from 127.0.0.1', () => {
    expect(parsePreviewPort('http://127.0.0.1:8080/')).toEqual({ port: 8080, path: '/' });
  });

  it('defaults to port 80 when no port specified', () => {
    expect(parsePreviewPort('http://localhost/path')).toEqual({ port: 80, path: '/path' });
  });

  it('preserves query string in path', () => {
    expect(parsePreviewPort('http://localhost:3000/api?foo=bar')).toEqual({ port: 3000, path: '/api?foo=bar' });
  });

  it('returns null for non-localhost URLs', () => {
    expect(parsePreviewPort('https://example.com/path')).toBeNull();
  });

  it('handles bare port number input', () => {
    expect(parsePreviewPort('3000')).toEqual({ port: 3000, path: '/' });
  });
});

describe('buildPreviewUrl', () => {
  const cloud: PreviewAddressing = {
    loopbackOrigin: null, previewDomain: 'preview.example.com', machineId: 'mid1', hostExtraSuffix: '-ws-abc', serverUrl: 'wss://ws.example.com',
  };
  const community: PreviewAddressing = {
    loopbackOrigin: { protocol: 'http:', machineLabel: 'local', domain: 'localhost', port: 3001 },
    previewDomain: 'localhost', machineId: null, hostExtraSuffix: '', serverUrl: 'ws://127.0.0.1:3001',
  };

  it('the cloud: the edge’s per-port host, with the session token', () => {
    expect(buildPreviewUrl('http://localhost:5173/a?b=1', cloud, 'jwt')).toBe('https://5173-mid1-ws-abc.preview.example.com/a?b=1&token=jwt');
    expect(buildPreviewUrl('5173', cloud, null)).toBe('https://5173-mid1-ws-abc.preview.example.com/');
  });

  it('the cloud without a preview host: the workspace’s path-based proxy', () => {
    expect(buildPreviewUrl('http://localhost:5173/a', { ...cloud, machineId: null }, 'jwt')).toBe('https://ws.example.com/preview-proxy/5173/a?token=jwt');
    expect(buildPreviewUrl('http://localhost:5173/a', { ...cloud, machineId: null, serverUrl: null }, 'jwt')).toBe('http://localhost:5173/a');
  });

  it('a loopback preview domain (Community): the port’s own origin on this server, no machine id needed', () => {
    expect(buildPreviewUrl('http://localhost:5173/a?b=1', community, null)).toBe('http://5173-local.localhost:3001/a?b=1');
    expect(buildPreviewUrl('127.0.0.1:8080', community, null)).toBe('http://8080-local.localhost:3001/');
    // A server that does hand out tokens keeps doing so on these origins.
    expect(buildPreviewUrl('5173', community, 'tok')).toBe('http://5173-local.localhost:3001/?token=tok');
  });

  it('leaves addresses that are not the workspace’s own alone', () => {
    expect(buildPreviewUrl('https://example.com/x', community, null)).toBe('https://example.com/x');
  });
});

describe('withQueryParam', () => {
  it('adds the pair before the fragment, keeping the rest byte for byte', () => {
    expect(withQueryParam('http://h/p', 't', 'v')).toBe('http://h/p?t=v');
    expect(withQueryParam('http://h/p?q=a%20b&arr[]=1', 't', 'v')).toBe('http://h/p?q=a%20b&arr[]=1&t=v');
    expect(withQueryParam('http://h/p?q=1#frag?x', 't', 'v')).toBe('http://h/p?q=1&t=v#frag?x');
    expect(withQueryParam('http://h/p?', 't', 'v')).toBe('http://h/p?t=v');
    expect(withQueryParam('http://h/p', 't', 'a b')).toBe('http://h/p?t=a%20b');
  });
});
