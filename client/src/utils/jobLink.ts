/**
 * Job share links: `<web app>/job/<token>`.
 *
 * A job's in-app address (`/server/:sid/project/:pid/jobs/:id`) is long, and a
 * job lives only on its server, so the cloud keeps one short token per
 * (server, job) — minted when someone presses Share link — and turns it back
 * into that address when the link is opened.
 */
import { authedFetch } from '@runhq/ui';
import { buildTabPath } from '../pages/serverPath';

export interface JobLinkTarget {
  serverId: string;
  projectId: string;
  jobId: string;
}

/** The in-app path of a job share link. */
export function jobSharePath(token: string): string {
  return `/job/${encodeURIComponent(token)}`;
}

/** Where an opened job link goes: the job, in its project's Jobs tool. */
export function jobLinkDestination(target: JobLinkTarget): string {
  return buildTabPath(target.serverId, target.projectId, 'jobs', target.jobId);
}

/** The job's share-link path (`/job/<token>`), or null when the cloud would not mint one. */
export async function mintJobSharePath(
  target: JobLinkTarget,
  opts: { apiUrl: string; fetchImpl?: typeof fetch },
): Promise<string | null> {
  const doFetch = opts.fetchImpl ?? authedFetch;
  try {
    const res = await doFetch(`${opts.apiUrl}/api/job-links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
    });
    if (!res.ok) return null;
    const token = (await res.json())?.data?.token;
    return typeof token === 'string' && token ? jobSharePath(token) : null;
  } catch (err) {
    console.error('[jobLink] Failed to mint job link:', err);
    return null;
  }
}

/** What a job link points at, or null (no such link, no access, or the request failed). */
export async function resolveJobLink(
  token: string,
  opts: { apiUrl: string; fetchImpl?: typeof fetch },
): Promise<JobLinkTarget | null> {
  const doFetch = opts.fetchImpl ?? authedFetch;
  try {
    const res = await doFetch(`${opts.apiUrl}/api/job-links/${encodeURIComponent(token)}/resolve`);
    if (!res.ok) return null;
    const data = (await res.json())?.data;
    const ok = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
    if (!data || !ok(data.serverId) || !ok(data.projectId) || !ok(data.jobId)) return null;
    return { serverId: data.serverId, projectId: data.projectId, jobId: data.jobId };
  } catch (err) {
    console.error('[jobLink] Failed to resolve job link:', err);
    return null;
  }
}
