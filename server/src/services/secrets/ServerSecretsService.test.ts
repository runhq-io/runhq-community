// server/src/services/secrets/ServerSecretsService.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvSecretsStore } from './EnvSecretsStore.js';
import { ServerSecretsService } from './ServerSecretsService.js';

let dir: string;
let svc: ServerSecretsService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'srvsecrets-'));
  svc = new ServerSecretsService(dir, new EnvSecretsStore());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ServerSecretsService', () => {
  it('read returns [] initially', () => {
    expect(svc.read()).toEqual([]);
  });

  it('replace then read round-trips', () => {
    svc.replace([{ name: 'FLY_API_TOKEN', value: 'fly_xyz' }]);
    expect(svc.read()).toEqual([{ name: 'FLY_API_TOKEN', value: 'fly_xyz' }]);
  });

  it('does NOT create a .gitignore (dataDir is not a repo)', () => {
    svc.replace([{ name: 'A', value: 'b' }]);
    expect(existsSync(join(dir, '.gitignore'))).toBe(false);
  });

  it('exposes the secrets as a flat env map', () => {
    svc.replace([{ name: 'A', value: 'b' }, { name: 'C', value: 'd' }]);
    expect(svc.asEnv()).toEqual({ A: 'b', C: 'd' });
  });
});
