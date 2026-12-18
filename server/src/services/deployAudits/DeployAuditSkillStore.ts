/**
 * The skills deploy audits follow, fetched from where they are published.
 *
 * An audit names a skill by its git repo (`https://github.com/cloudflare/security-audit-skill`)
 * and, when the repo holds several, by the `name:` in its SKILL.md front
 * matter. Before each run the repo is brought up to date in a cache under the
 * workspace's data dir — a shallow clone the first time, a shallow fetch +
 * hard reset after — so an audit always follows the skill as published, and a
 * workspace that is briefly offline still runs on the copy it has (the run is
 * told the copy may be stale rather than failing the deploy on a network blip).
 *
 * The cache is read by the auditor only: nothing in it is ever executed by the
 * workspace, and the auditor itself has read-only tools.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Bound on a clone/fetch — a skill repo is small; a stall is a network problem. */
const FETCH_TIMEOUT_MS = 90_000;
/** How deep under the repo root SKILL.md files are looked for (`skills/<name>/SKILL.md` is depth 2). */
const MAX_SKILL_DEPTH = 4;
const SKILL_FILE = 'SKILL.md';

export class DeployAuditSkillError extends Error {
  override name = 'DeployAuditSkillError';
}

/** A skill ready for an auditor to read. */
export interface ResolvedDeployAuditSkill {
  /** The skill's `name:` (or its directory name when the front matter has none). */
  name: string;
  description: string | null;
  /** Absolute directory holding the SKILL.md and its companion files. */
  dir: string;
  /** Absolute path of the SKILL.md. */
  skillFile: string;
  /** Commit of the copy being used. */
  commit: string | null;
  /** Set when the copy could not be refreshed and an older one is used — why. */
  staleReason: string | null;
}

export interface DeployAuditSkillStoreDeps {
  /** Workspace data dir; the cache lives at `<dataDir>/deploy-audit-skills`. */
  dataDir: string;
  /** Seam for tests: run `git <args>` in `cwd`. */
  git?: (cwd: string, args: string[]) => Promise<string>;
}

/** Read `name:` / `description:` from a SKILL.md's YAML front matter (flat scalar keys only). */
export function parseSkillFrontMatter(text: string): { name: string | null; description: string | null } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return { name: null, description: null };
  const read = (key: string): string | null => {
    const line = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(match[1]!);
    if (!line) return null;
    const value = line[1]!.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    return value || null;
  };
  return { name: read('name'), description: read('description') };
}

/** Every SKILL.md under `root`, shallowest first, then by path — so a repo's "first" skill is stable. */
export function findSkillFiles(root: string, maxDepth = MAX_SKILL_DEPTH): string[] {
  const found: Array<{ file: string; depth: number }> = [];
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === SKILL_FILE) found.push({ file: full, depth });
      else if (entry.isDirectory() && !entry.isSymbolicLink() && depth < maxDepth) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return found.sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file)).map((f) => f.file);
}

export class DeployAuditSkillStore {
  private readonly root: string;
  private readonly git: (cwd: string, args: string[]) => Promise<string>;
  /** One refresh per repo at a time: two audits naming the same skill share it. */
  private readonly inFlight = new Map<string, Promise<{ commit: string | null; staleReason: string | null }>>();

  constructor(deps: DeployAuditSkillStoreDeps) {
    this.root = path.join(deps.dataDir, 'deploy-audit-skills');
    this.git = deps.git ?? (async (cwd, args) => {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        timeout: FETCH_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        // Never prompt for credentials: a skill repo is public, and a prompt
        // would hang the deploy until the timeout.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
        maxBuffer: 4 * 1024 * 1024,
      });
      return stdout;
    });
  }

  /** The cache directory for a repo URL. */
  dirFor(url: string): string {
    return path.join(this.root, createHash('sha256').update(url).digest('hex').slice(0, 24));
  }

  /** Bring the repo up to date and find the skill to follow. */
  async resolve(url: string, skillName?: string | null): Promise<ResolvedDeployAuditSkill> {
    const dir = this.dirFor(url);
    let refresh = this.inFlight.get(dir);
    if (!refresh) {
      refresh = this.refresh(url, dir).finally(() => this.inFlight.delete(dir));
      this.inFlight.set(dir, refresh);
    }
    const { commit, staleReason } = await refresh;

    const files = findSkillFiles(dir);
    if (files.length === 0) throw new DeployAuditSkillError(`${url} has no ${SKILL_FILE}`);
    const skills = files.map((file) => {
      const meta = parseSkillFrontMatter(fs.readFileSync(file, 'utf8'));
      return { file, name: meta.name ?? path.basename(path.dirname(file)), description: meta.description };
    });
    const wanted = skillName?.trim();
    const skill = wanted ? skills.find((s) => s.name === wanted) : skills[0];
    if (!skill) {
      throw new DeployAuditSkillError(`${url} has no skill named "${wanted}" — it has ${skills.map((s) => `"${s.name}"`).join(', ')}`);
    }
    return { name: skill.name, description: skill.description, dir: path.dirname(skill.file), skillFile: skill.file, commit, staleReason };
  }

  private async refresh(url: string, dir: string): Promise<{ commit: string | null; staleReason: string | null }> {
    fs.mkdirSync(this.root, { recursive: true });
    const head = async (): Promise<string | null> => (await this.git(dir, ['rev-parse', 'HEAD']).catch(() => '')).trim() || null;

    if (fs.existsSync(path.join(dir, '.git'))) {
      try {
        await this.git(dir, ['fetch', '--depth', '1', '--quiet', 'origin', 'HEAD']);
        await this.git(dir, ['reset', '--hard', '--quiet', 'FETCH_HEAD']);
        return { commit: await head(), staleReason: null };
      } catch (err) {
        const why = err instanceof Error ? err.message.split('\n')[0]! : String(err);
        console.warn(`[DeployAudit] could not refresh skill ${url}, using the cached copy: ${why}`);
        return { commit: await head(), staleReason: `could not fetch the latest version (${why})` };
      }
    }

    // First use: clone beside the final path, then move it in — a clone cut
    // off halfway never leaves a directory that looks like a usable cache.
    const staging = `${dir}.clone-${process.pid}-${Date.now()}`;
    try {
      await this.git(this.root, ['clone', '--depth', '1', '--quiet', '--', url, staging]);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(staging, dir);
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      const why = err instanceof Error ? err.message.split('\n')[0]! : String(err);
      throw new DeployAuditSkillError(`Could not fetch the skill at ${url}: ${why}`);
    }
    return { commit: await head(), staleReason: null };
  }
}
