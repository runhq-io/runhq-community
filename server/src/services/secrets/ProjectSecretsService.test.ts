// server/src/services/secrets/ProjectSecretsService.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvSecretsStore } from './EnvSecretsStore.js';
import { ProjectSecretsService, NoProjectFolderError } from './ProjectSecretsService.js';

let dir: string;
let svc: ProjectSecretsService;

// Minimal ProjectLookup stub — only `get(id)` with startingFolder is used.
function makeService(folderById: Record<string, string | null>) {
  const lookup = {
    get: (id: string) => (id in folderById ? { startingFolder: folderById[id] } : null),
  };
  return new ProjectSecretsService(lookup, new EnvSecretsStore());
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'projsecrets-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ProjectSecretsService', () => {
  it('read returns [] for a project whose .env does not exist', () => {
    svc = makeService({ p1: dir });
    expect(svc.read('p1')).toEqual([]);
  });

  it('replace then read round-trips and writes the project .env', () => {
    svc = makeService({ p1: dir });
    svc.replace('p1', [{ name: 'GH_TOKEN', value: 'abc' }]);
    expect(svc.read('p1')).toEqual([{ name: 'GH_TOKEN', value: 'abc' }]);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('GH_TOKEN=abc');
  });

  it('replace adds a .gitignore guarding .env', () => {
    svc = makeService({ p1: dir });
    svc.replace('p1', [{ name: 'A', value: 'b' }]);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.env');
  });

  it('throws NoProjectFolderError when the project has no startingFolder', () => {
    svc = makeService({ p1: null });
    expect(() => svc.read('p1')).toThrow(NoProjectFolderError);
    expect(() => svc.replace('p1', [])).toThrow(NoProjectFolderError);
  });

  it('throws NoProjectFolderError when the project does not exist', () => {
    svc = makeService({});
    expect(() => svc.read('ghost')).toThrow(NoProjectFolderError);
  });
});
