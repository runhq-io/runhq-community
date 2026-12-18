import { describe, it, expect, vi } from 'vitest';
import { jobLinkDestination, jobSharePath, mintJobSharePath, resolveJobLink } from './jobLink';

const target = { serverId: 'ws_example5_eeeeee', projectId: 'tank_ExampleProject01', jobId: 'job_ExampleJob000001' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('jobLink', () => {
  it('a share link is /job/<token>', () => {
    expect(jobSharePath('AbCdEf1234')).toBe('/job/AbCdEf1234');
  });

  it('an opened link lands on the job in its project', () => {
    expect(jobLinkDestination(target)).toBe('/server/ws_example5_eeeeee/project/tank_ExampleProject01/jobs/job_ExampleJob000001');
  });

  it('mints through POST /api/job-links', async () => {
    const fetchImpl = vi.fn(async () => json(200, { data: { token: 'AbCdEf1234' } }));
    expect(await mintJobSharePath(target, { apiUrl: 'https://api.test', fetchImpl })).toBe('/job/AbCdEf1234');
    expect(fetchImpl).toHaveBeenCalledWith('https://api.test/api/job-links', expect.objectContaining({ method: 'POST', body: JSON.stringify(target) }));
  });

  it('mints nothing when the cloud refuses or is unreachable', async () => {
    expect(await mintJobSharePath(target, { apiUrl: 'https://api.test', fetchImpl: vi.fn(async () => json(404, {})) })).toBeNull();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await mintJobSharePath(target, { apiUrl: 'https://api.test', fetchImpl: vi.fn(async () => { throw new Error('offline'); }) })).toBeNull();
    errSpy.mockRestore();
  });

  it('resolves through GET /api/job-links/:token/resolve', async () => {
    const fetchImpl = vi.fn(async () => json(200, { data: target }));
    expect(await resolveJobLink('AbCdEf1234', { apiUrl: 'https://api.test', fetchImpl })).toEqual(target);
    expect(fetchImpl).toHaveBeenCalledWith('https://api.test/api/job-links/AbCdEf1234/resolve');
  });

  it('resolves to nothing on 404 or a malformed answer', async () => {
    expect(await resolveJobLink('x', { apiUrl: 'https://api.test', fetchImpl: vi.fn(async () => json(404, {})) })).toBeNull();
    expect(await resolveJobLink('x', { apiUrl: 'https://api.test', fetchImpl: vi.fn(async () => json(200, { data: { serverId: 'ws_a' } })) })).toBeNull();
  });
});
