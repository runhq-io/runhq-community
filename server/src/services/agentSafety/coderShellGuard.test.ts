/**
 * The terminal guard, exercised the way a job's terminal runs it: a real bash
 * with the guard's environment, running the commands RunHQ's own templates
 * write, against stand-in `claude`/`codex` binaries that print their argv.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { coderLaunchSafety } from './coderLaunchSafety.js';
import { coderShellGuardEnv } from './coderShellGuard.js';
import { CODEX_LAUNCH_FLAGS } from '../../workflow/templates.js';

const community = coderLaunchSafety({ bypass: 'only-when-confined' }, { gitPushProtected: true, deploy: true, sandboxEscape: true, newEgressHost: true });
const cloud = coderLaunchSafety({ bypass: 'always' }, { gitPushProtected: false, deploy: false, sandboxEscape: false, newEgressHost: false });
const gate = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: "node '/x/hook.mjs' abc" }] }] } };

let bin: string;
beforeAll(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-bin-'));
  for (const name of ['claude', 'codex']) {
    const p = path.join(bin, name);
    fs.writeFileSync(p, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
    fs.chmodSync(p, 0o755);
  }
});
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

/** argv the stand-in binary received when `command` ran in an interactive-style bash with `env`. */
function argvOf(env: Record<string, string>, command: string): string[] {
  const r = spawnSync('bash', ['-c', command], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: os.tmpdir(), ...env },
    encoding: 'utf8',
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split('\n').filter(Boolean);
}

describe('coder shell guard', () => {
  it('unconfined: the claude a template launches gets no bypass flag, and the CLI is told to refuse bypass', () => {
    const env = coderShellGuardEnv({ safety: community, confined: false, gateSettings: gate });
    const argv = argvOf(env, `claude --session-id 's' 'do it' --name 'task:1' --dangerously-skip-permissions --model opus`);
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(argv).toEqual(expect.arrayContaining(['--session-id', 's', 'do it', '--name', 'task:1', '--model', 'opus']));
    const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    expect(settings.permissions).toEqual({ disableBypassPermissionsMode: 'disable' });
    expect(settings.hooks).toEqual(gate.hooks);
  });

  it('unconfined: every bypass spelling is removed', () => {
    const env = coderShellGuardEnv({ safety: community, confined: false, gateSettings: null });
    expect(argvOf(env, 'claude --allow-dangerously-skip-permissions -p hi')).not.toContain('--allow-dangerously-skip-permissions');
    const a = argvOf(env, 'claude --permission-mode bypassPermissions -p hi');
    expect(a).not.toContain('bypassPermissions');
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('default');
    expect(argvOf(env, 'claude --permission-mode=bypassPermissions')).toContain('--permission-mode=default');
    // Behind `&&`, in a resume branch, after `cd` — wherever the word `claude` runs.
    expect(argvOf(env, `cd / && if true; then claude --resume x --dangerously-skip-permissions; fi`)).not.toContain('--dangerously-skip-permissions');
  });

  it('unconfined: the codex flags RunHQ templates write are rewritten to codex\'s own sandbox with approvals', () => {
    const env = coderShellGuardEnv({ safety: community, confined: false, gateSettings: null });
    // CODEX_LAUNCH_FLAGS carries a `${RUNHQ_BROWSER_NOTE:+…}` expansion — empty here.
    const argv = argvOf(env, `codex ${CODEX_LAUNCH_FLAGS} 'fix it'`);
    expect(argv).not.toContain('danger-full-access');
    expect(argv).not.toContain('never');
    expect(argv).toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', 'fix it']);
    expect(argvOf(env, 'codex resume abc -s danger-full-access -a never --yolo --dangerously-bypass-approvals-and-sandbox hi'))
      .toEqual(['resume', 'abc', '-s', 'workspace-write', '-a', 'on-request', 'hi']);
    expect(argvOf(env, 'codex --sandbox=danger-full-access --ask-for-approval=never x')).toEqual(['--sandbox=workspace-write', '--ask-for-approval=on-request', 'x']);
  });

  it('confined: bypass flags pass (the sandbox is the boundary); only the gate hook is added', () => {
    const env = coderShellGuardEnv({ safety: community, confined: true, gateSettings: gate });
    const argv = argvOf(env, 'claude --dangerously-skip-permissions -p hi');
    expect(argv).toContain('--dangerously-skip-permissions');
    expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toEqual(gate);
    expect(env['BASH_FUNC_codex%%']).toBeUndefined();
    expect(argvOf(env, `codex ${CODEX_LAUNCH_FLAGS} x`)).toContain('danger-full-access');
  });

  it('Cloud: installs nothing', () => {
    expect(coderShellGuardEnv({ safety: cloud, confined: false, gateSettings: null })).toEqual({});
  });

  it('control: without the guard, the same template command does pass the bypass flag', () => {
    expect(argvOf({}, 'claude --dangerously-skip-permissions -p hi')).toContain('--dangerously-skip-permissions');
  });
});
