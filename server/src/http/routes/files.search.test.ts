/**
 * Cross-file search — the editor's "search across files".
 *
 * Driven against a real directory rather than a mocked FileService: the point
 * of the route is the escaping, the cap and the gate, and each of those is only
 * meaningful against the real search.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { FileService } from '../../services/FileService.js';
import { createAgentFileRoutes } from './agent-files.js';
import type { RouteDeps, Variables } from './deps.js';

function write(dir: string, rel: string, content: string) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

describe('GET /files/search', () => {
  let dir: string;
  const prevBase = process.env.PROJECT_BASE_DIR;

  function appFor(perms: Record<string, boolean>) {
    const deps = {
      // The server's own data dir is elsewhere: the files here are a member's work (services/files/PathAuthority.ts),
      // a project folder under the project base folder.
      config: { authMode: 'token', serverId: 'ws_t', dataDir: `${dir}-data` } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: () => perms,
        hasPermission: () => false,
        hasAgentPermission: () => false,
      } as unknown as RouteDeps['roleService'],
      fileService: new FileService({ dataDir: dir, projectDir: dir }),
      // The search root is derived from the PROJECT, never from the caller.
      projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: dir } : null), list: () => [{ startingFolder: dir }] },
    } as unknown as RouteDeps;
    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createAgentFileRoutes(deps));
    return app;
  }

  const app = () => appFor({ manage_agent: true });
  const search = async (qs: string) => {
    const res = await app().request(`/files/search?projectId=p1&${qs}`);
    return { status: res.status, body: await res.json() };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-search-'));
    process.env.PROJECT_BASE_DIR = fs.realpathSync(os.tmpdir());
    write(dir, 'src/billing/fees.ts', 'export const feeRate = 0.05;\nconst other = 1;\n');
    write(dir, 'src/ledger/post.ts', 'import { feeRate } from "../billing/fees";\n');
    write(dir, 'README.md', 'The feeRate is configurable.\n');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevBase === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBase;
  });

  it('finds a string across every file, with path and line number', async () => {
    const { status, body } = await search('q=feeRate');
    expect(status).toBe(200);
    const files = body.data.matches.map((m: { file: string }) => m.file).sort();
    expect(files).toEqual(['README.md', 'src/billing/fees.ts', 'src/ledger/post.ts']);
    const hit = body.data.matches.find((m: { file: string }) => m.file === 'src/billing/fees.ts');
    expect(hit.line).toBe(1);
    expect(hit.content).toContain('feeRate');
  });

  it('narrows by glob', async () => {
    const { body } = await search('q=feeRate&glob=' + encodeURIComponent('**/*.ts'));
    const files = body.data.matches.map((m: { file: string }) => m.file);
    expect(files).not.toContain('README.md');
    expect(files).toContain('src/billing/fees.ts');
  });

  it('treats the query as LITERAL text by default', async () => {
    // `0.05` as a regex would also match `0x05`, and `(` alone would throw.
    write(dir, 'src/rates.ts', 'const a = 0x05;\nconst b = 0.05;\n');
    const { body } = await search('q=' + encodeURIComponent('0.05'));
    const lines = body.data.matches.map((m: { content: string }) => m.content);
    expect(lines.some((l: string) => l.includes('0.05'))).toBe(true);
    expect(lines.some((l: string) => l.includes('0x05'))).toBe(false);
  });

  it('does not choke on regex metacharacters typed as text', async () => {
    write(dir, 'src/re.ts', 'const pattern = "(a+)+$";\n');
    const { status, body } = await search('q=' + encodeURIComponent('(a+)+$'));
    expect(status).toBe(200);
    expect(body.data.matches).toHaveLength(1);
  });

  it('accepts a real regex only when asked explicitly', async () => {
    const { body } = await search('q=' + encodeURIComponent('fee(Rate|Cap)') + '&regex=1');
    expect(body.data.matches.length).toBeGreaterThan(0);
  });

  it('rejects an invalid regex with a usable message', async () => {
    const { status, body } = await search('q=' + encodeURIComponent('fee(') + '&regex=1');
    expect(status).toBe(400);
    expect(body.error).toMatch(/Invalid regular expression/);
  });

  it('refuses a query too short to be worth scanning for', async () => {
    const { status, body } = await search('q=f');
    expect(status).toBe(400);
    expect(body.error).toMatch(/at least 2 characters/);
  });

  it('caps results, STOPS scanning, and says it truncated them', async () => {
    write(dir, 'big.txt', Array.from({ length: 50 }, () => 'feeRate').join('\n'));
    const { body } = await search('q=feeRate&limit=10');
    expect(body.data.matches).toHaveLength(10);
    expect(body.data.truncated).toBe(true);
  });

  it('skips a file too large to be worth grepping', async () => {
    // 3MB of matches: reading it to search it can exhaust memory on its own.
    write(dir, 'huge.txt', 'feeRate\n'.repeat(400_000));
    const { body } = await search('q=feeRate&limit=1000');
    expect(body.data.matches.some((m: { file: string }) => m.file === 'huge.txt')).toBe(false);
    // …and the normal files are still searched.
    expect(body.data.matches.some((m: { file: string }) => m.file === 'README.md')).toBe(true);
  });

  it('reports no truncation when everything fits', async () => {
    const { body } = await search('q=feeRate');
    expect(body.data.truncated).toBe(false);
  });

  it('refuses to search without a known project — the root is never caller-supplied', async () => {
    // A caller-named root meant `root=/` walked the whole host filesystem.
    expect((await app().request('/files/search?q=feeRate')).status).toBe(400);
    expect((await app().request('/files/search?q=feeRate&projectId=nope')).status).toBe(400);
    expect((await app().request(`/files/search?q=feeRate&root=${encodeURIComponent('/')}`)).status).toBe(400);
  });

  it('refuses a member without manage_agent, and leaks no content', async () => {
    write(dir, '.env', 'SECRET=s3cr3t\n');
    const res = await appFor({ view_agent: true }).request('/files/search?projectId=p1&q=SECRET');
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('s3cr3t');
  });

  it('finds file NAMES without reading content, for quick open', async () => {
    const res = await app().request('/files/find?projectId=p1');
    const body = await res.json();
    expect(body.data.paths).toContain('src/billing/fees.ts');
    expect(body.data.paths).toContain('README.md');
    expect(body.data.truncated).toBe(false);
  });

  it('find narrows by glob and refuses without a root', async () => {
    const res = await app().request(`/files/find?projectId=p1&glob=${encodeURIComponent('**/*.md')}`);
    expect((await res.json()).data.paths).toEqual(['README.md']);
    expect((await app().request('/files/find')).status).toBe(400);
  });

  it('find is gated the same way as search', async () => {
    const res = await appFor({ view_agent: true }).request('/files/find?projectId=p1');
    expect(res.status).toBe(403);
  });

  // ---------------------------------------------------------------------
  // The options a search box is expected to have. Each of these was either
  // absent or silently ignored before: the panel's one toggle sent `regex`
  // while showing an "Aa" icon, and the engine matched case-insensitively
  // with no way to say otherwise.
  // ---------------------------------------------------------------------

  it('matches case-insensitively by default and exactly on request', async () => {
    write(dir, 'src/case.ts', 'const FeeRate = 1;\nconst feerate = 2;\n');
    const loose = await search('q=FeeRate');
    expect(loose.body.data.matches.filter((m: { file: string }) => m.file === 'src/case.ts')).toHaveLength(2);

    const exact = await search('q=FeeRate&case=1');
    const lines = exact.body.data.matches
      .filter((m: { file: string }) => m.file === 'src/case.ts')
      .map((m: { content: string }) => m.content);
    expect(lines).toEqual(['const FeeRate = 1;']);
  });

  it('matches whole words only on request', async () => {
    write(dir, 'src/word.ts', 'const fee = 1;\nconst feeRate = 2;\n');
    const loose = await search('q=fee');
    expect(loose.body.data.matches.filter((m: { file: string }) => m.file === 'src/word.ts')).toHaveLength(2);

    const words = await search('q=fee&word=1');
    const lines = words.body.data.matches
      .filter((m: { file: string }) => m.file === 'src/word.ts')
      .map((m: { content: string }) => m.content);
    expect(lines).toEqual(['const fee = 1;']);
  });

  it('applies whole-word to the whole regex, not to one alternative', async () => {
    write(dir, 'src/alt.ts', 'const fee = 1;\nconst cap = 2;\nconst feeCap = 3;\n');
    const { body } = await search('q=' + encodeURIComponent('fee|cap') + '&regex=1&word=1');
    const lines = body.data.matches
      .filter((m: { file: string }) => m.file === 'src/alt.ts')
      .map((m: { content: string }) => m.content);
    expect(lines).toEqual(['const fee = 1;', 'const cap = 2;']);
  });

  it('returns where each match sits in the line, so results can highlight it', async () => {
    write(dir, 'src/twice.ts', 'const feeRate = feeRate;\n');
    const { body } = await search('q=feeRate');
    const hit = body.data.matches.find((m: { file: string }) => m.file === 'src/twice.ts');
    expect(hit.ranges).toEqual([
      { start: 6, end: 13 },
      { start: 16, end: 23 },
    ]);
    expect(hit.content.slice(hit.ranges[0].start, hit.ranges[0].end)).toBe('feeRate');
  });

  it('expands a typed include glob the way the search box means it', async () => {
    // `*.ts` means "every .ts file", not "every .ts file in the root dir" —
    // which is what it meant to `glob`, so this search returned nothing.
    const { body } = await search('q=feeRate&glob=' + encodeURIComponent('*.ts'));
    const files = body.data.matches.map((m: { file: string }) => m.file);
    expect(files).toContain('src/billing/fees.ts');
    expect(files).not.toContain('README.md');
  });

  it('accepts several comma-separated include globs', async () => {
    const { body } = await search('q=feeRate&glob=' + encodeURIComponent('*.md, src/ledger/**'));
    const files = body.data.matches.map((m: { file: string }) => m.file).sort();
    expect(files).toEqual(['README.md', 'src/ledger/post.ts']);
  });

  it('treats a bare name in the include box as a file OR a folder', async () => {
    const byFolder = await search('q=feeRate&glob=billing');
    expect(byFolder.body.data.matches.map((m: { file: string }) => m.file)).toEqual(['src/billing/fees.ts']);
    const byName = await search('q=feeRate&glob=README.md');
    expect(byName.body.data.matches.map((m: { file: string }) => m.file)).toEqual(['README.md']);
  });

  it('excludes what the exclude box names, folders included', async () => {
    const { body } = await search('q=feeRate&exclude=' + encodeURIComponent('billing, *.md'));
    expect(body.data.matches.map((m: { file: string }) => m.file)).toEqual(['src/ledger/post.ts']);
  });

  it('never lets a glob point outside the project', async () => {
    // `..` resolves against the search root inside `glob`, so it is the one
    // include that can name a file the project does not own. Reading one was
    // already impossible — every match is realpath-checked against the root
    // before it is opened — but the WALK still climbed out, which on a real
    // box means listing the whole home directory to search one project. The
    // pattern is dropped up front now; this pins both halves.
    fs.writeFileSync(path.join(dir, '..', 'outside-feeRate.txt'), 'feeRate\n');
    const { status, body } = await search('q=feeRate&glob=' + encodeURIComponent('../**/*'));
    expect(status).toBe(200);
    const files = body.data.matches.map((m: { file: string }) => m.file).sort();
    // The `..` is dropped, so this searches the project as if unfiltered
    // instead of reaching up a level and finding nothing it is allowed to read.
    expect(files).toEqual(['README.md', 'src/billing/fees.ts', 'src/ledger/post.ts']);
  });

  it('returns a window around the match instead of a whole minified line', async () => {
    const line = `${'x'.repeat(5000)}feeRate${'y'.repeat(5000)}`;
    write(dir, 'bundle.js', `${line}\n`);
    const { body } = await search('q=feeRate');
    const hit = body.data.matches.find((m: { file: string }) => m.file === 'bundle.js');
    expect(hit.content.length).toBeLessThanOrEqual(400);
    // The offsets still point at the match, now relative to the window.
    expect(hit.content.slice(hit.ranges[0].start, hit.ranges[0].end)).toBe('feeRate');
    // …and the caller can still say where in the real line this came from.
    expect(hit.contentOffset).toBeGreaterThan(0);
  });

  it('caps the highlight ranges one line can carry', async () => {
    write(dir, 'many.txt', `${'feeRate '.repeat(500)}\n`);
    const { body } = await search('q=feeRate');
    const hit = body.data.matches.find((m: { file: string }) => m.file === 'many.txt');
    expect(hit.ranges.length).toBeLessThanOrEqual(100);
  });

  it('skips binary files instead of matching their mojibake', async () => {
    fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x66, 0x65, 0x65]));
    const { body } = await search('q=' + encodeURIComponent('fee'));
    expect(body.data.matches.some((m: { file: string }) => m.file === 'logo.png')).toBe(false);
  });

  it('survives a regex that can match nothing at all', async () => {
    // `x?` matches the empty string at every position: enumerating matches
    // without advancing past a zero-length one never terminates.
    const { status, body } = await search('q=' + encodeURIComponent('fee|x?') + '&regex=1');
    expect(status).toBe(200);
    expect(body.data.matches.length).toBeGreaterThan(0);
  });

  it('honours the exact query string the client builds', async () => {
    // The other half of this assertion lives in
    // packages/ui/src/api/serverApi.filesSearch.test.ts, which pins the params
    // the client sends. Both sides passing their own tests while disagreeing on
    // a parameter name is how every search 400'd for a whole release.
    const params = new URLSearchParams({
      projectId: 'p1',
      q: 'feeRate',
      regex: '1',
      case: '1',
      word: '1',
      glob: 'src, *.ts',
      exclude: 'ledger, *.md',
      limit: '50',
    });
    const res = await app().request(`/files/search?${params}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.matches.map((m: { file: string }) => m.file)).toEqual(['src/billing/fees.ts']);
    expect(body.data.matches[0].ranges).toEqual([{ start: 13, end: 20 }]);
  });

  it('skips node_modules and .git, which no one wants in results', async () => {
    write(dir, 'node_modules/pkg/index.js', 'const feeRate = 1;\n');
    write(dir, '.git/COMMIT_EDITMSG', 'feeRate\n');
    const { body } = await search('q=feeRate');
    const files = body.data.matches.map((m: { file: string }) => m.file);
    expect(files.some((f: string) => f.startsWith('node_modules/'))).toBe(false);
    expect(files.some((f: string) => f.startsWith('.git/'))).toBe(false);
  });
});
