/**
 * Where a link a message wrote goes — inside the app, or out of it.
 */
import { describe, it, expect, vi } from 'vitest';
import { resolveChatHref, type ChatHrefLookups } from './chatHrefs';

const PAGE = 'https://app.example.com/server/srv_1/project/proj_1/todo';
const SERVER = 'srv_1';
const JOB_URL = 'https://app.example.com/server/srv_1/project/proj_1/jobs/job_ExampleJob000006';

const FILES_PATH = '/server/srv_1/project/proj_1/files';

const lookups = (
  surface = vi.fn(() => ({ path: '/resolved', apply: vi.fn() })),
  file: ChatHrefLookups['file'] = vi.fn(() => ({ path: FILES_PATH, apply: vi.fn() })),
) => ({
  pageUrl: PAGE,
  serverId: SERVER,
  surface,
  file,
});

describe('a link into this app', () => {
  it('is in-app, as the app’s own path, and carries the surface’s store writes', () => {
    const apply = vi.fn();
    const surface = vi.fn(() => ({ path: '/resolved', apply }));
    const destination = resolveChatHref(JOB_URL, lookups(surface));
    expect(destination).toMatchObject({ href: '/server/srv_1/project/proj_1/jobs/job_ExampleJob000006', external: false });
    expect(surface).toHaveBeenCalledWith({ kind: 'job', projectId: 'proj_1', jobId: 'job_ExampleJob000006' });
    destination!.apply!();
    expect(apply).toHaveBeenCalled();
  });

  it('reads a relative path the same way as the absolute URL of the same page', () => {
    expect(resolveChatHref('/server/srv_1/project/proj_1/jobs/job_ExampleJob000006', lookups()))
      .toMatchObject({ href: '/server/srv_1/project/proj_1/jobs/job_ExampleJob000006', external: false });
  });

  it('keeps the query and the hash — they are part of the page', () => {
    const destination = resolveChatHref('https://app.example.com/server/srv_1/project/proj_1/settings?section=github#repo', lookups());
    expect(destination!.href).toBe('/server/srv_1/project/proj_1/settings?section=github#repo');
    expect(destination!.external).toBe(false);
  });

  it('is still in-app when no surface answers to it — a share link is a page too', () => {
    const surface = vi.fn(() => null);
    const destination = resolveChatHref('/task/0badf00d', { ...lookups(), surface });
    expect(destination).toEqual({ href: '/task/0badf00d', external: false });
  });

  it('does not ask for a surface with no workspace connected', () => {
    const surface = vi.fn(() => null);
    expect(resolveChatHref(JOB_URL, { ...lookups(), serverId: null, surface }))
      .toMatchObject({ external: false });
    expect(surface).not.toHaveBeenCalled();
  });
});

describe('a link out of this app', () => {
  it('opens in a new tab, with the href exactly as the message wrote it', () => {
    expect(resolveChatHref('https://github.com/runhq-io/runhq/pull/666', lookups()))
      .toEqual({ href: 'https://github.com/runhq-io/runhq/pull/666', external: true });
  });

  it('treats another host of the same product as outside — it is a different app instance', () => {
    expect(resolveChatHref('https://staging.example.com/server/srv_1/project/proj_1/todo', lookups()))
      .toMatchObject({ external: true });
  });

  it('leaves a non-web scheme alone', () => {
    expect(resolveChatHref('mailto:hi@example.com', lookups())).toMatchObject({ external: true });
  });
});

describe('nothing to link', () => {
  it('is null for an empty href', () => {
    expect(resolveChatHref('', lookups())).toBeNull();
    expect(resolveChatHref(undefined, lookups())).toBeNull();
  });

  it('is null for an href no browser could parse', () => {
    expect(resolveChatHref('http://[', lookups())).toBeNull();
  });
});

describe('a link to a file on the workspace', () => {
  it('opens the file in Files — the absolute-path link Codex writes', () => {
    const apply = vi.fn();
    const file = vi.fn(() => ({ path: FILES_PATH, apply }));
    const destination = resolveChatHref('/home/user/projects/app/src/HttpServer.ts', lookups(undefined, file));
    expect(file).toHaveBeenCalledWith({ path: '/home/user/projects/app/src/HttpServer.ts' });
    expect(destination).toEqual({ href: FILES_PATH, external: false, title: '/home/user/projects/app/src/HttpServer.ts', apply });
  });

  it('carries the line, written as a suffix or as GitHub’s #L', () => {
    const file = vi.fn(() => ({ path: FILES_PATH, apply: vi.fn() }));
    resolveChatHref('/srv/app/server.ts:4564', lookups(undefined, file));
    resolveChatHref('/srv/app/server.ts:12:7', lookups(undefined, file));
    resolveChatHref('/srv/app/server.ts#L30-L40', lookups(undefined, file));
    expect(file.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      { path: '/srv/app/server.ts', line: 4564 },
      { path: '/srv/app/server.ts', line: 12 },
      { path: '/srv/app/server.ts', line: 30 },
    ]);
  });

  it('decodes a path markdown percent-encoded', () => {
    const file = vi.fn(() => ({ path: FILES_PATH, apply: vi.fn() }));
    resolveChatHref('/home/me/My%20Project/Report.md:3', lookups(undefined, file));
    expect(file).toHaveBeenCalledWith({ path: '/home/me/My Project/Report.md', line: 3 });
  });

  it('reads a file:// URL the same way', () => {
    const file = vi.fn(() => ({ path: FILES_PATH, apply: vi.fn() }));
    expect(resolveChatHref('file:///tmp/recording.mp4', lookups(undefined, file))).toMatchObject({ href: FILES_PATH, external: false });
    expect(file).toHaveBeenCalledWith({ path: '/tmp/recording.mp4' });
  });

  it('is nothing to link when there is nowhere to open it — never the 404 page', () => {
    expect(resolveChatHref('/app/data/home/x.ts', lookups(undefined, vi.fn(() => null)))).toBeNull();
  });

  it('never takes a page of the app for a file', () => {
    const file = vi.fn(() => ({ path: FILES_PATH, apply: vi.fn() }));
    resolveChatHref('/server/srv_1/project/proj_1/jobs/job_ExampleJob00001', lookups(undefined, file));
    resolveChatHref('/task/0badf00d', lookups(undefined, file));
    resolveChatHref('/settings', lookups(undefined, file));
    resolveChatHref('//cdn.example.com/a.js', lookups(undefined, file));
    expect(file).not.toHaveBeenCalled();
  });
});
