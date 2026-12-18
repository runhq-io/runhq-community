import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureCredentialSecret } from './localCredentialSecret.js';

describe('ensureCredentialSecret', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-secret-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('creates a non-empty secret + a 0600 file', () => {
    const s = ensureCredentialSecret(dir);
    expect(s).toMatch(/^[0-9a-f]{64}$/);
    const file = path.join(dir, '.runhq-cred-token');
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(s);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('is idempotent — returns the same secret on a second call', () => {
    const a = ensureCredentialSecret(dir);
    const b = ensureCredentialSecret(dir);
    expect(b).toBe(a);
  });
});
