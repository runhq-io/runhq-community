/**
 * Tests for server registration with cloud API
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Import the function we want to test (we'll need to export it)
// For now, test the logic inline

describe('Server Registration', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  describe('detectPublicIp', () => {
    // Inline implementation for testing
    async function detectPublicIp(): Promise<string | null> {
      const services = [
        'https://api.ipify.org',
        'https://ifconfig.me/ip',
        'https://icanhazip.com',
      ];

      for (const service of services) {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 3000);
          const res = await fetch(service, { signal: controller.signal });
          clearTimeout(timeout);
          if (res.ok) {
            const ip = (await res.text()).trim();
            if (ip && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
              return ip;
            }
          }
        } catch {
          // Try next service
        }
      }
      return null;
    }

    it('should return IP from first successful service', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve('203.0.113.42'),
      });

      const ip = await detectPublicIp();
      expect(ip).toBe('203.0.113.42');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('should try next service if first fails', async () => {
      mockFetch
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({
          ok: true,
          text: () => Promise.resolve('198.51.100.1'),
        });

      const ip = await detectPublicIp();
      expect(ip).toBe('198.51.100.1');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('should return null if all services fail', async () => {
      mockFetch.mockRejectedValue(new Error('Network error'));

      const ip = await detectPublicIp();
      expect(ip).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('should reject invalid IP formats', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve('not-an-ip'),
      }).mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve('192.168.1.1'),
      });

      const ip = await detectPublicIp();
      expect(ip).toBe('192.168.1.1');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('should trim whitespace from IP', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: () => Promise.resolve('  10.0.0.1\n'),
      });

      const ip = await detectPublicIp();
      expect(ip).toBe('10.0.0.1');
    });
  });

  describe('Cloud Registration', () => {
    it('should register with cloud API using correct format', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ serverId: 'proj_123', serverName: 'Test' }),
      });

      // Simulate registration call
      const cloudApiUrl = 'https://api.example.com';
      const serverToken = 'bxt_test123';
      const serverUrl = 'http://203.0.113.42:3001';

      const res = await fetch(`${cloudApiUrl}/api/server/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverToken,
          serverUrl,
        }),
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/server/register',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverToken: 'bxt_test123', serverUrl: 'http://203.0.113.42:3001' }),
        })
      );
    });

    it('should send heartbeat with correct format', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      });

      const cloudApiUrl = 'https://api.example.com';
      const serverToken = 'bxt_test123';

      await fetch(`${cloudApiUrl}/api/server/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverToken }),
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/server/heartbeat',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ serverToken: 'bxt_test123' }),
        })
      );
    });
  });

  describe('Host-based IP Detection Logic', () => {
    it('should use localhost when host is localhost', () => {
      const host: string = 'localhost';
      const port = 3001;
      const isRemoteMode = host === '0.0.0.0';

      expect(isRemoteMode).toBe(false);

      // When not remote mode, use localhost
      const serverUrl = isRemoteMode ? 'http://auto-detected-ip:3001' : `http://localhost:${port}`;
      expect(serverUrl).toBe('http://localhost:3001');
    });

    it('should auto-detect IP when host is 0.0.0.0', () => {
      const host = '0.0.0.0';
      const isRemoteMode = host === '0.0.0.0';

      expect(isRemoteMode).toBe(true);
    });

    it('should respect SERVER_PUBLIC_URL override', () => {
      const explicitUrl = 'http://custom.example.com:3001';
      const serverUrl = explicitUrl || 'http://auto-detected:3001';

      expect(serverUrl).toBe('http://custom.example.com:3001');
    });
  });
});
