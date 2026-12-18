/**
 * Writes into a coder HOME, done as whoever owns that HOME.
 *
 * A coder home is writable by the coder that lives in it. When jobs are isolated it belongs to the job's own uid, and
 * the job can put a symlink anywhere in it: `~/.claude -> /etc`, `~/.claude.json -> /etc/passwd`, a dangling
 * `~/.profile -> /etc/cron.d/x`. The server is root. Had root written the mirrored sign-in, the seeded config or the
 * trust list by PATH, it would have written through those links: root writes anywhere the job points it, i.e. the
 * job is root. So the server never does: it states what the home should contain (a plan) and the plan runs AS THE
 * HOME'S OWNER (`setpriv --reuid`, no capabilities, no new privileges), where a planted link can only reach what that
 * owner could write anyway. The content (the owner's sign-in, read by root from root's own home) is handed over on
 * stdin; nothing else crosses.
 *
 * A home still owned by root (isolation off: the bwrap-confined coders of before) is written in-process, by the same
 * code, as it always was.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export type HomeOp =
  /** A directory (and its parents) under the home. */
  | { op: 'mkdir'; rel: string }
  /**
   * A file's content, replaced atomically (an exclusive staging file renamed over it: never written through what sits
   * there). when: `always`; `absent` (only if nothing is there); `differs` (only if it is not already this content).
   */
  | { op: 'write'; rel: string; b64: string; mode: number; when: 'always' | 'absent' | 'differs' }
  /** A file removed (a link is removed itself, never its target). */
  | { op: 'remove'; rel: string }
  /** Claude Code's folder trust for these working directories, merged into a JSON file (`.claude.json`). */
  | { op: 'trust'; rel: string; cwds: string[] }
  /**
   * Top-level boolean settings merged into a JSON file — e.g. Claude Code's first-run screens recorded as done
   * (`hasCompletedOnboarding` in `.claude.json`, `skipDangerousModePermissionPrompt` in `.claude/settings.json`).
   * Nothing else in the file changes.
   */
  | { op: 'flags'; rel: string; flags: Record<string, boolean> }
  /** Keys of a settings file's `env` block set and removed (the RunHQ pool's gateway). Nothing else in the file changes. */
  | { op: 'env'; rel: string; set: Record<string, string>; unset: string[] };

/**
 * Applies a plan inside `home`. Self-contained on purpose (its source is what the owner's process runs, `node -e`):
 * it may use only its arguments.
 */
function runHomePlan(fsm: typeof fs, pathm: typeof path, home: string, ops: HomeOp[], tag: string): void {
  const inside = (rel: string): string => {
    const p = pathm.resolve(home, rel);
    if (p !== home && !p.startsWith(home + pathm.sep)) throw new Error(`${rel} is outside the home`);
    return p;
  };
  const replace = (dest: string, content: Buffer, mode: number): void => {
    fsm.mkdirSync(pathm.dirname(dest), { recursive: true });
    const staging = pathm.join(pathm.dirname(dest), `.${pathm.basename(dest)}.${tag}-${Math.random().toString(16).slice(2)}`);
    const fd = fsm.openSync(staging, 'wx', mode); // O_EXCL: never through a link
    try {
      fsm.writeFileSync(fd, content);
    } finally {
      fsm.closeSync(fd);
    }
    try {
      fsm.renameSync(staging, dest); // replaces what is there (a link included), never writes through it
    } catch (err) {
      fsm.rmSync(staging, { force: true });
      throw err;
    }
  };
  const lstat = (p: string): fs.Stats | null => {
    try {
      return fsm.lstatSync(p);
    } catch {
      return null;
    }
  };
  for (const o of ops) {
    if (o.op === 'mkdir') {
      fsm.mkdirSync(inside(o.rel), { recursive: true });
    } else if (o.op === 'remove') {
      fsm.rmSync(inside(o.rel), { force: true });
    } else if (o.op === 'write') {
      const dest = inside(o.rel);
      const content = Buffer.from(o.b64, 'base64');
      const st = lstat(dest);
      if (o.when === 'absent' && st) continue;
      if (o.when === 'differs' && st?.isFile()) {
        try {
          if (fsm.readFileSync(dest).equals(content)) continue;
        } catch {
          // unreadable: replace it
        }
      }
      replace(dest, content, o.mode);
    } else if (o.op === 'trust' || o.op === 'flags' || o.op === 'env') {
      // A merge into Claude Code's own state/settings file. Rewritten only when it actually changes: the file may be
      // the one a live `claude` keeps rewriting (an unconfined coder's is the owner's own), so a no-op must not touch
      // it. A file that is there but is not a JSON object is not ours to replace — a merge that cannot read what it
      // merges into would destroy it — so it is left exactly as it is.
      const file = inside(o.rel);
      const st = lstat(file);
      let parsed: Record<string, unknown> = {};
      if (st) {
        if (!st.isFile()) continue;
        let value: unknown;
        try {
          const text = fsm.readFileSync(file, 'utf8');
          value = text.trim() === '' ? {} : JSON.parse(text);
        } catch {
          continue;
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        parsed = value as Record<string, unknown>;
      }
      let changed = false;
      if (o.op === 'flags') {
        for (const [key, value] of Object.entries(o.flags)) {
          if (parsed[key] !== value) {
            parsed[key] = value;
            changed = true;
          }
        }
      } else if (o.op === 'env') {
        const env = (parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env) ? { ...parsed.env } : {}) as Record<string, unknown>;
        for (const key of o.unset) {
          if (key in env) {
            delete env[key];
            changed = true;
          }
        }
        for (const [key, value] of Object.entries(o.set)) {
          if (env[key] !== value) {
            env[key] = value;
            changed = true;
          }
        }
        if (Object.keys(env).length > 0) parsed.env = env;
        else delete parsed.env;
      } else {
        const projects = (parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {}) as Record<string, Record<string, unknown>>;
        for (const c of o.cwds) {
          const entry = projects[c] && typeof projects[c] === 'object' ? projects[c] : {};
          if (entry.hasTrustDialogAccepted !== true) {
            entry.hasTrustDialogAccepted = true;
            changed = true;
          }
          projects[c] = entry;
        }
        parsed.projects = projects;
      }
      if (changed) replace(file, Buffer.from(`${JSON.stringify(parsed)}\n`), 0o600);
    }
  }
}

/** What the owner's process runs: the function above, its plan on stdin. */
const OWNER_SCRIPT = `process.umask(0o077);try{(${runHomePlan.toString()})(require('fs'),require('path'),process.argv[1],JSON.parse(require('fs').readFileSync(0,'utf8')),'runhq')}catch(e){process.stderr.write(String(e&&e.message||e));process.exit(1)}`;

const SETPRIV_CANDIDATES = ['/usr/bin/setpriv', '/bin/setpriv'];

/**
 * Applies `ops` inside `home`, as `home`'s owner. Root-owned (or our own) home: in-process. Anyone else's: in a
 * process of theirs, or not at all (throws) — never as root through their links.
 */
export function applyHomePlan(home: string, ops: HomeOp[]): void {
  if (ops.length === 0) return;
  const st = fs.lstatSync(home);
  if (!st.isDirectory()) throw new Error(`${home} is not a directory`);
  const me = process.getuid?.() ?? 0;
  if (st.uid === me) {
    runHomePlan(fs, path, home, ops, `runhq-${process.pid}`);
    return;
  }
  if (me !== 0) throw new Error(`${home} belongs to uid ${st.uid}; only root can write it as its owner`);
  const setpriv = SETPRIV_CANDIDATES.find((p) => fs.existsSync(p));
  if (!setpriv) throw new Error(`${home} belongs to uid ${st.uid}, and setpriv is missing: not writing it as root`);
  const r = spawnSync(
    setpriv,
    ['--reuid', String(st.uid), '--regid', String(st.gid), '--clear-groups', '--inh-caps=-all', '--bounding-set=-all', '--no-new-privs', '--', process.execPath, '-e', OWNER_SCRIPT, home],
    { input: JSON.stringify(ops), env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home }, cwd: '/', timeout: 30_000, encoding: 'utf8' },
  );
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`writing ${home} as its owner failed: ${(r.stderr || '').trim().slice(0, 500)}`);
}
