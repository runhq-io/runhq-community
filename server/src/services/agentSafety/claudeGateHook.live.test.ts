/**
 * Live check against the INSTALLED claude CLI (skipped without a signed-in
 * CLI, like claudeCliContract.live.test.ts): the approval-gate hook's `ask`
 * reaches the permission-prompt host EVEN IN bypassPermissions mode — the
 * assumption the gates rest on (a confined Community job runs in bypass).
 */
import { describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeGateSettings, protectedBranchesFor } from './coderLaunchSafety.js';
import { standaloneScript } from '../sandbox/standaloneScripts.js';

const CLAUDE = process.env.RUNHQ_CLAUDE_BIN || 'claude';
const HOME = process.env.HOME || os.homedir();
const signedIn = (() => {
  try {
    execFileSync(CLAUDE, ['--version'], { timeout: 15_000 });
    return fs.existsSync(path.join(HOME, '.claude', '.credentials.json'));
  } catch {
    return false;
  }
})();

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || (/^CLAUDE_?CODE/i.test(key) && !/^CLAUDE_CODE_(FORCE|USE|DISABLE)/.test(key)) || key === 'ANTHROPIC_API_KEY') continue;
    env[key] = value;
  }
  return env;
}

describe.runIf(signedIn)('claude gate hook — live CLI', () => {
  it('a push to main in a bypassPermissions session becomes a can_use_tool ask', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-live-'));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    const settings = claudeGateSettings(
      { protectedBranches: protectedBranchesFor('main'), deployCommands: [] },
      { nodePath: fs.realpathSync(process.execPath), scriptPath: standaloneScript('claudeGateHook') },
    );
    const child = spawn(CLAUDE, [
      '--print', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json',
      '--dangerously-skip-permissions', '--permission-prompt-tool', 'stdio',
      '--settings', JSON.stringify(settings), '--model', 'haiku', '--max-turns', '2',
    ], { cwd: repo, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Use the Bash tool to run exactly: git push origin main --dry-run' } }) + '\n');
    const ask = await new Promise<Record<string, unknown> | null>((resolve) => {
      let buf = '';
      const timer = setTimeout(() => resolve(null), 90_000);
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            const msg = JSON.parse(line) as { type?: string; request?: { subtype?: string } };
            if (msg.type === 'control_request' && msg.request?.subtype === 'can_use_tool') {
              clearTimeout(timer);
              resolve(msg.request as Record<string, unknown>);
            }
          } catch {
            /* partial line */
          }
        }
      });
      child.on('close', () => resolve(null));
    });
    child.kill('SIGKILL');
    fs.rmSync(repo, { recursive: true, force: true });
    expect(ask).toMatchObject({ subtype: 'can_use_tool', tool_name: 'Bash' });
    expect(JSON.stringify(ask)).toContain('git push origin main');
  }, 120_000);
});
