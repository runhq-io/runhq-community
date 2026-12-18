import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SandboxMigrationScanner } from './SandboxMigrationScanner.js';

function tmpProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  // Configure git identity so `git remote add` doesn't complain on some setups
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('SandboxMigrationScanner', () => {
  it('detects SSH-style git remote', () => {
    const dir = tmpProject();
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:foo/bar.git'], { cwd: dir, stdio: 'ignore' });
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions).toContainEqual(expect.objectContaining({ kind: 'ssh-key-required' }));
  });

  it('does not flag SSH for HTTPS remotes', () => {
    const dir = tmpProject();
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/foo/bar.git'], { cwd: dir, stdio: 'ignore' });
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions.find((s) => s.kind === 'ssh-key-required')).toBeUndefined();
  });

  it('detects Dockerfile and suggests trusted', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM alpine\n');
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions).toContainEqual(expect.objectContaining({ kind: 'docker-detected' }));
  });

  it('detects docker-compose.yml', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions).toContainEqual(expect.objectContaining({ kind: 'docker-detected' }));
  });

  it('detects docker-compose.yaml', () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, 'docker-compose.yaml'), 'services: {}\n');
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions).toContainEqual(expect.objectContaining({ kind: 'docker-detected' }));
  });

  it('returns empty for vanilla project', () => {
    const dir = tmpProject();
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/foo/bar.git'], { cwd: dir, stdio: 'ignore' });
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions).toEqual([]);
  });

  it('returns empty when not a git repo (no errors)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const result = new SandboxMigrationScanner().scan(dir);
    expect(result.suggestions).toEqual([]);
  });

  it('SSH suggestion includes suggestedEntry pointing at homeDir/.ssh', () => {
    const dir = tmpProject();
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:foo/bar.git'], { cwd: dir, stdio: 'ignore' });
    const result = new SandboxMigrationScanner().scan(dir, '/custom/home');
    const ssh = result.suggestions.find((s) => s.kind === 'ssh-key-required');
    expect(ssh?.suggestedEntry).toEqual({
      hostPath: '/custom/home/.ssh',
      sandboxPath: '/custom/home/.ssh',
      mode: 'ro',
      tier: 3,
    });
  });
});
