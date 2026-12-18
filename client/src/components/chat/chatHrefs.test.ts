/**
 * Where a link a message wrote goes — inside the app, or out of it.
 */
import { describe, it, expect, vi } from 'vitest';
import { resolveChatHref } from './chatHrefs';

const PAGE = 'https://app.example.com/server/srv_1/project/proj_1/todo';
const SERVER = 'srv_1';
const JOB_URL = 'https://app.example.com/server/srv_1/project/proj_1/jobs/job_ExampleJob000006';

const lookups = (surface = vi.fn(() => ({ path: '/resolved', apply: vi.fn() }))) => ({
  pageUrl: PAGE,
  serverId: SERVER,
  surface,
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
