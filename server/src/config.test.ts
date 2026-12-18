import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig, resetConfig } from './config.js';
import { randomBytes } from 'node:crypto';

describe('Config', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Reset environment and config
    process.env = { ...originalEnv };
    // The machine running the tests may have its own (a workspace has
    // HOST=0.0.0.0, AUTH_MODE=cloud): each test sets what it means.
    delete process.env.HOST;
    delete process.env.AUTH_MODE;
    resetConfig();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetConfig();
  });

  describe('loadConfig', () => {
    describe('database path', () => {
      it('is server.db in DATA_DIR, so one directory holds the server’s state', () => {
        delete process.env.DATABASE_PATH;
        process.env.DATA_DIR = '/srv/runhq-data';
        expect(loadConfig().databasePath).toBe('/srv/runhq-data/server.db');
      });

      it('is DATABASE_PATH when set', () => {
        process.env.DATABASE_PATH = '/srv/db/server.db';
        process.env.DATA_DIR = '/srv/runhq-data';
        expect(loadConfig().databasePath).toBe('/srv/db/server.db');
      });
    });

    describe('project base dir', () => {
      it('is the cloud workspace volume unless the edition says otherwise', () => {
        delete process.env.PROJECT_BASE_DIR;
        expect(loadConfig().projectBaseDir).toBe('/app/data/home');
      });

      it('is the edition default, derived from the data dir', () => {
        delete process.env.PROJECT_BASE_DIR;
        process.env.DATA_DIR = '/srv/runhq-data';
        const config = loadConfig({ defaultProjectBaseDir: ({ dataDir }) => `${dataDir}/projects` });
        expect(config.projectBaseDir).toBe('/srv/runhq-data/projects');
      });

      it('is PROJECT_BASE_DIR when set, whatever the edition default', () => {
        process.env.PROJECT_BASE_DIR = '/srv/elsewhere';
        process.env.DATA_DIR = '/srv/runhq-data';
        const config = loadConfig({ defaultProjectBaseDir: ({ dataDir }) => `${dataDir}/projects` });
        expect(config.projectBaseDir).toBe('/srv/elsewhere');
      });
    });

    it('should load default config when no env vars set', () => {
      // Clear any env vars that might affect defaults
      delete process.env.PORT;
      delete process.env.HOST;
      delete process.env.SERVER_ID;
      delete process.env.AUTH_MODE;
      delete process.env.DATABASE_PATH;
      delete process.env.VERSION;

      const config = loadConfig();

      expect(config.port).toBe(3001);
      // Loopback unless asked: an unconfigured server is never reachable from the network.
      expect(config.host).toBe('127.0.0.1');
      expect(config.serverId).toBe('ws_dev');
      expect(config.authMode).toBe('none');
      expect(config.databasePath).toContain('server.db');
      expect(config.version).toBe('0.1.0');
    });

    it('should load custom values from env', () => {
      process.env.PORT = '4000';
      process.env.HOST = '127.0.0.1';
      process.env.SERVER_ID = 'ws_custom';
      process.env.SERVER_NAME = 'My Custom Server';
      process.env.VERSION = '1.0.0';

      const config = loadConfig();

      expect(config.port).toBe(4000);
      expect(config.host).toBe('127.0.0.1');
      expect(config.serverId).toBe('ws_custom');
      expect(config.serverName).toBe('My Custom Server');
      expect(config.version).toBe('1.0.0');
    });

    // AUTH_MODE=none gives every request owner rights: never on an address
    // other computers can reach.
    it.each(['0.0.0.0', '::', '192.168.1.20', 'my-box.local'])('refuses AUTH_MODE=none on HOST=%s', (host) => {
      delete process.env.AUTH_MODE;
      process.env.HOST = host;
      expect(() => loadConfig()).toThrow(/AUTH_MODE=none \(no sign-in\) can't listen on HOST=/);
      process.env.AUTH_MODE = 'none';
      expect(() => loadConfig()).toThrow(/AUTH_MODE=none/);
    });

    it.each(['127.0.0.1', 'localhost', '::1'])('allows AUTH_MODE=none on loopback HOST=%s', (host) => {
      process.env.AUTH_MODE = 'none';
      process.env.HOST = host;
      expect(loadConfig().host).toBe(host);
    });

    it('an authenticating server may listen on every interface (the workspace image)', () => {
      process.env.AUTH_MODE = 'token';
      process.env.STATIC_TOKEN = 'test-token';
      process.env.HOST = '0.0.0.0';
      expect(loadConfig().host).toBe('0.0.0.0');
    });

    it('should validate AUTH_MODE values', () => {
      process.env.AUTH_MODE = 'invalid';

      expect(() => loadConfig()).toThrow("Invalid AUTH_MODE: invalid");
    });

    it('should require STATIC_TOKEN when AUTH_MODE=token', () => {
      process.env.AUTH_MODE = 'token';

      expect(() => loadConfig()).toThrow('STATIC_TOKEN is required when AUTH_MODE=token');
    });

    it('should accept valid token auth config', () => {
      process.env.AUTH_MODE = 'token';
      process.env.STATIC_TOKEN = 'my-secret-token';

      const config = loadConfig();

      expect(config.authMode).toBe('token');
      expect(config.staticToken).toBe('my-secret-token');
    });

    it('should require CLOUD_API_URL when AUTH_MODE=cloud', () => {
      delete process.env.CLOUD_API_URL;
      delete process.env.SERVER_TOKEN;
      process.env.AUTH_MODE = 'cloud';

      expect(() => loadConfig()).toThrow('CLOUD_API_URL is required when AUTH_MODE=cloud');
    });

    it('should require SERVER_TOKEN when AUTH_MODE=cloud', () => {
      delete process.env.SERVER_TOKEN;
      process.env.AUTH_MODE = 'cloud';
      process.env.CLOUD_API_URL = 'https://api.example.com';

      expect(() => loadConfig()).toThrow('SERVER_TOKEN is required when AUTH_MODE=cloud');
    });

    it('should accept valid cloud auth config', () => {
      process.env.AUTH_MODE = 'cloud';
      process.env.CLOUD_API_URL = 'https://api.example.com';
      const serverToken = `bxt_${randomBytes(8).toString('hex')}`;
      process.env.SERVER_TOKEN = serverToken;
      process.env.SERVER_SESSION_PUBLIC_KEY_PEM = '-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----';

      const config = loadConfig();

      expect(config.authMode).toBe('cloud');
      expect(config.cloudApiUrl).toBe('https://api.example.com');
      expect(config.serverToken).toBe(serverToken);
    });

    it('should throw on invalid PORT number', () => {
      process.env.PORT = 'not-a-number';

      expect(() => loadConfig()).toThrow('Invalid number for environment variable PORT');
    });
  });

  /**
   * Bug reproduction test: cloudApiUrl not being used as apiUrl fallback
   *
   * User report: Agents show "error" status with "API URL not configured"
   * even though CLOUD_API_URL is set in .env
   *
   * Root cause: The compiled dist/index.js is stale:
   * - dist/index.js line 32: new AgentRunner(config.apiUrl, ...)
   * - src/index.ts line 72-73: config.apiUrl || config.cloudApiUrl
   *
   * The fix exists in source but needs to be compiled.
   */
  describe('cloudApiUrl fallback for AgentRunner', () => {
    it('should load cloudApiUrl from CLOUD_API_URL env var', () => {
      process.env.CLOUD_API_URL = 'http://localhost:8080';

      const config = loadConfig();

      expect(config.cloudApiUrl).toBe('http://localhost:8080');
    });

    it('should load apiUrl from API_URL env var', () => {
      process.env.API_URL = 'http://api.example.com';

      const config = loadConfig();

      expect(config.apiUrl).toBe('http://api.example.com');
    });

    it('should have apiUrl as null when API_URL is not set', () => {
      delete process.env.API_URL;

      const config = loadConfig();

      expect(config.apiUrl).toBeNull();
    });

    /**
     * BUG SCENARIO: User has CLOUD_API_URL set but not API_URL
     *
     * Expected: AgentRunner should use cloudApiUrl as fallback
     * Actual (with stale dist/): AgentRunner gets null and shows "API URL not configured"
     *
     * The fallback logic in index.ts should pick cloudApiUrl:
     *   const apiEndpoint = config.apiUrl || config.cloudApiUrl;
     */
    it('BUG SCENARIO: apiUrl null but cloudApiUrl set - fallback should work', () => {
      delete process.env.API_URL;
      process.env.CLOUD_API_URL = 'http://localhost:8080';

      const config = loadConfig();

      // apiUrl should be null (API_URL not set)
      expect(config.apiUrl).toBeNull();

      // cloudApiUrl should be set
      expect(config.cloudApiUrl).toBe('http://localhost:8080');

      // The fallback logic in index.ts should pick cloudApiUrl:
      // const apiEndpoint = config.apiUrl || config.cloudApiUrl;
      const apiEndpoint = config.apiUrl || config.cloudApiUrl;
      expect(apiEndpoint).toBe('http://localhost:8080');
    });
  });
});
