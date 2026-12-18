import { describe, expect, it } from 'vitest';
import {
  getLoopbackServerPublicPort,
  isOwnLoopbackPreviewHost,
} from './control-host.js';

describe('getLoopbackServerPublicPort', () => {
  it('extracts explicit loopback ports', () => {
    expect(getLoopbackServerPublicPort('http://localhost:41181')).toBe(41181);
    expect(getLoopbackServerPublicPort('http://127.0.0.1:3001')).toBe(3001);
    expect(getLoopbackServerPublicPort('http://0.0.0.0:61987')).toBe(61987);
  });

  it('uses default HTTP/HTTPS ports', () => {
    expect(getLoopbackServerPublicPort('http://localhost')).toBe(80);
    expect(getLoopbackServerPublicPort('https://localhost')).toBe(443);
  });

  it('rejects non-loopback and malformed URLs', () => {
    expect(getLoopbackServerPublicPort('https://srv.example.com:41181')).toBeNull();
    expect(getLoopbackServerPublicPort('file:///tmp/socket')).toBeNull();
    expect(getLoopbackServerPublicPort('not a url')).toBeNull();
    expect(getLoopbackServerPublicPort(undefined)).toBeNull();
  });
});

describe('isOwnLoopbackPreviewHost', () => {
  it('matches a preview host whose port is the loopback SERVER_PUBLIC_URL port', () => {
    expect(isOwnLoopbackPreviewHost({
      host: '41181-0e000000000004.example.net',
      previewDomain: 'example.net',
      serverPublicUrl: 'http://localhost:41181',
    })).toBe(true);
  });

  it('rejects other preview ports', () => {
    expect(isOwnLoopbackPreviewHost({
      host: '3000-0e000000000004.example.net',
      previewDomain: 'example.net',
      serverPublicUrl: 'http://localhost:41181',
    })).toBe(false);
  });

  it('rejects real Fly machines so production preview routing is unchanged', () => {
    expect(isOwnLoopbackPreviewHost({
      host: '41181-0e000000000004.example.net',
      previewDomain: 'example.net',
      serverPublicUrl: 'http://localhost:41181',
      currentFlyMachineId: '0e000000000004',
    })).toBe(false);
  });

  it('rejects non-loopback public URLs and legacy preview hosts', () => {
    expect(isOwnLoopbackPreviewHost({
      host: '41181-0e000000000004.example.net',
      previewDomain: 'example.net',
      serverPublicUrl: 'https://srv.example.com:41181',
    })).toBe(false);

    expect(isOwnLoopbackPreviewHost({
      host: '0e000000000004.example.net',
      previewDomain: 'example.net',
      serverPublicUrl: 'http://localhost:41181',
    })).toBe(false);
  });
});
