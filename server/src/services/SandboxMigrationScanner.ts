import * as fs from 'node:fs';
import * as path from 'node:path';
import { runGitSync } from './git/gitExec.js';

export interface ScanSuggestion {
  kind: 'ssh-key-required' | 'docker-detected';
  message: string;
  suggestedEntry?: { hostPath: string; sandboxPath: string; mode: 'ro' | 'rw'; tier: 3 };
}

export interface ScanResult {
  suggestions: ScanSuggestion[];
}

export class SandboxMigrationScanner {
  scan(projectFolder: string, homeDir: string = process.env.HOME ?? '/root'): ScanResult {
    const suggestions: ScanSuggestion[] = [];

    const remote = this.gitRemoteUrl(projectFolder);
    if (remote && /^[\w.-]+@[\w.-]+:/.test(remote)) {
      suggestions.push({
        kind: 'ssh-key-required',
        message: 'SSH git remote detected. Add ~/.ssh (read-only) to the allowlist if you need git push/pull.',
        suggestedEntry: {
          hostPath: path.join(homeDir, '.ssh'),
          sandboxPath: path.join(homeDir, '.ssh'),
          mode: 'ro',
          tier: 3,
        },
      });
    }

    if (
      fs.existsSync(path.join(projectFolder, 'Dockerfile')) ||
      fs.existsSync(path.join(projectFolder, 'docker-compose.yml')) ||
      fs.existsSync(path.join(projectFolder, 'docker-compose.yaml'))
    ) {
      suggestions.push({
        kind: 'docker-detected',
        message: 'Docker detected. The sandbox is incompatible with /var/run/docker.sock — consider marking the project as "Trusted" to disable the sandbox for it.',
      });
    }

    return { suggestions };
  }

  private gitRemoteUrl(dir: string): string | null {
    // Hardened + run as the tree's owning account when jobs are isolated: reading config as root in a job-writable
    // repo could follow a planted include.path (see gitExec/IsolationPolicy).
    const res = runGitSync(dir, ['config', '--get', 'remote.origin.url']);
    return res.code === 0 ? res.stdout.trim() || null : null;
  }
}
