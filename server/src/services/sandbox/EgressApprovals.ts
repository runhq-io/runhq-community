/**
 * Hosts a project's owner approved for its confined runs ("Allow always" on
 * an egress approval), kept in `<dataDir>/egress/approved-hosts.json` (0600,
 * dir 0700). Read on every allowlist lookup through an mtime-checked cache,
 * written atomically.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeEgressHost } from './egressAllowlist.js';

type Approved = Record<string, string[]>;

export class EgressApprovals {
  private readonly file: string;
  private cache: { mtimeMs: number; data: Approved } | null = null;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'approved-hosts.json');
  }

  private read(): Approved {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      return {};
    }
    if (!st.isFile()) throw new Error(`${this.file} is not a regular file`);
    if (this.cache && this.cache.mtimeMs === st.mtimeMs) return this.cache.data;
    const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
    const data: Approved = {};
    if (parsed && typeof parsed === 'object') {
      for (const [projectId, hosts] of Object.entries(parsed as Record<string, unknown>)) {
        if (Array.isArray(hosts)) data[projectId] = hosts.map((h) => normalizeEgressHost(String(h))).filter((h): h is string => !!h);
      }
    }
    this.cache = { mtimeMs: st.mtimeMs, data };
    return data;
  }

  list(projectId: string): string[] {
    return this.read()[projectId] ?? [];
  }

  add(projectId: string, host: string): void {
    const h = normalizeEgressHost(host);
    if (!h) throw new Error(`not a host name: ${host}`);
    const data = { ...this.read() };
    const hosts = new Set(data[projectId] ?? []);
    if (hosts.has(h)) return;
    hosts.add(h);
    data[projectId] = [...hosts].sort();
    this.write(data);
  }

  remove(projectId: string, host: string): void {
    const data = { ...this.read() };
    data[projectId] = (data[projectId] ?? []).filter((x) => x !== host);
    this.write(data);
  }

  private write(data: Approved): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'w' });
    fs.renameSync(tmp, this.file);
    this.cache = null;
  }
}
