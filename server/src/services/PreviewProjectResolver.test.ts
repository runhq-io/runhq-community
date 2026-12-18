import { describe, it, expect } from 'vitest';
import type { Job, Project } from '@runhq/server-protocol';
import {
  resolveProjectIdForPort,
  resolveProjectIdForPreviewPort,
  isPortPublic,
} from './PreviewProjectResolver.js';

function job(partial: Partial<Job>): Job {
  // Build with minimal valid fields, override per-test. The exact unrelated
  // field shapes don't matter — only previewPort/projectId/archivedAt/
  // updatedAt are read by the resolver.
  return {
    id: 'j',
    serverId: 's',
    projectId: 'p',
    agentId: 'a',
    status: 'idle',
    name: null,
    statusSummary: null,
    objective: null,
    result: null,
    error: null,
    activeModality: null,
    executionType: null,
    gitBranch: null,
    gitWorktreePath: null,
    previewUrl: null,
    previewPort: null,
    archivedAt: null,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
    ...partial,
  } as unknown as Job;
}

describe('resolveProjectIdForPort', () => {
  it('returns the projectId of the unique active job on the requested port', () => {
    const jobs = [
      job({ id: 'j1', projectId: 'proj-A', previewPort: 3000 }),
      job({ id: 'j2', projectId: 'proj-B', previewPort: 3001 }),
    ];
    expect(resolveProjectIdForPort(jobs, 3000)).toBe('proj-A');
    expect(resolveProjectIdForPort(jobs, 3001)).toBe('proj-B');
  });

  it('returns null when no job claims that port', () => {
    expect(resolveProjectIdForPort([], 3000)).toBeNull();
    expect(resolveProjectIdForPort([job({ previewPort: 3001, projectId: 'p' })], 3000)).toBeNull();
  });

  it('returns null when port is null/undefined/0', () => {
    const jobs = [job({ previewPort: 3000, projectId: 'p' })];
    expect(resolveProjectIdForPort(jobs, null as unknown as number)).toBeNull();
    expect(resolveProjectIdForPort(jobs, undefined as unknown as number)).toBeNull();
    expect(resolveProjectIdForPort(jobs, 0)).toBeNull();
  });

  it('ignores archived jobs (their previewPort is stale)', () => {
    const jobs = [job({ id: 'j1', projectId: 'p', previewPort: 3000, archivedAt: 1000 })];
    expect(resolveProjectIdForPort(jobs, 3000)).toBeNull();
  });

  it('on conflicting active claims, returns the most recently updated job (last writer wins)', () => {
    const jobs = [
      job({ id: 'j1', projectId: 'proj-A', previewPort: 3000, updatedAt: 100 }),
      job({ id: 'j2', projectId: 'proj-B', previewPort: 3000, updatedAt: 200 }),
    ];
    expect(resolveProjectIdForPort(jobs, 3000)).toBe('proj-B');
  });

  it('treats a job with archivedAt set as ignored even if it has the most recent updatedAt', () => {
    const jobs = [
      job({ id: 'j1', projectId: 'proj-A', previewPort: 3000, updatedAt: 100, archivedAt: null }),
      job({ id: 'j2', projectId: 'proj-B', previewPort: 3000, updatedAt: 999, archivedAt: 500 }),
    ];
    expect(resolveProjectIdForPort(jobs, 3000)).toBe('proj-A');
  });
});

function proj(tabs: Project['tabs']): Project {
  return { id: 'p1', serverId: 's1', name: 'P', tabs } as Project;
}

describe('isPortPublic', () => {
  it('true when a public browser tab claims the port', () => {
    const projects = [proj([{ id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true }])];
    expect(isPortPublic(projects, 3000)).toBe(true);
  });

  it('false when the matching browser tab is not public', () => {
    const projects = [proj([{ id: 'b1', type: 'browser', url: 'http://localhost:3000' }])];
    expect(isPortPublic(projects, 3000)).toBe(false);
  });

  it('false when a public tab claims a DIFFERENT port', () => {
    const projects = [proj([{ id: 'b1', type: 'browser', url: 'http://localhost:5173', public: true }])];
    expect(isPortPublic(projects, 3000)).toBe(false);
  });

  it('ignores terminal tabs entirely', () => {
    const projects = [proj([{ id: 't1', type: 'terminal', command: 'npm run dev' } as any])];
    expect(isPortPublic(projects, 3000)).toBe(false);
  });

  it('one project with two pages on the port: the public one makes it public', () => {
    const projects = [proj([
      { id: 'b1', type: 'browser', url: 'http://localhost:3000' },
      { id: 'b2', type: 'browser', url: 'http://localhost:3000/docs', public: true },
    ])];
    expect(isPortPublic(projects, 3000)).toBe(true);
  });

  it('false for null/zero port', () => {
    const projects = [proj([{ id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true }])];
    expect(isPortPublic(projects, null)).toBe(false);
  });
});

describe('isPortPublic — slot occupancy', () => {
  const PUBLIC_TAB_PROJECT = {
    id: 'proj_1',
    tabs: [{ id: 't1', type: 'browser' as const, url: 'http://localhost:3000', public: true }],
  } as any;

  it('is public when the main checkout holds the port', () => {
    expect(isPortPublic([PUBLIC_TAB_PROJECT], 3000, () => ({ kind: 'main', projectId: 'proj_1' }))).toBe(true);
  });

  it('is NOT public when a worktree holds the port', () => {
    // The public flag describes the TAB; the slot decides who is on the port.
    // While a worktree holds it the page is unreviewed branch code.
    expect(isPortPublic([PUBLIC_TAB_PROJECT], 3000,
      () => ({ kind: 'worktree', projectId: 'proj_1', jobId: 'job_1', branch: 'feat' }))).toBe(false);
  });

  it('is public again once the port is unoccupied', () => {
    // Derived, not stored — exposure lifts by itself on restore.
    expect(isPortPublic([PUBLIC_TAB_PROJECT], 3000, () => null)).toBe(true);
  });

  it('behaves exactly as before when no occupant resolver is supplied', () => {
    expect(isPortPublic([PUBLIC_TAB_PROJECT], 3000)).toBe(true);
    expect(isPortPublic([PUBLIC_TAB_PROJECT], 9999)).toBe(false);
  });

  it('a non-public tab stays non-public whoever holds the port', () => {
    const priv = { id: 'p', tabs: [{ id: 't', type: 'browser' as const, url: 'http://localhost:3000' }] } as any;
    expect(isPortPublic([priv], 3000, () => ({ kind: 'main', projectId: 'p' }))).toBe(false);
  });
});

describe('isPortPublic — the pinned port needs a POSITIVE main occupant', () => {
  const SLOT_PROJECT = {
    id: 'proj_1',
    previewMode: 'slot',
    previewBasePort: 3000,
    tabs: [{ id: 't1', type: 'browser' as const, url: 'http://localhost:3000', public: true }],
  } as any;

  it('is NOT public while the slot is empty between occupants', () => {
    // The window between stopping a worktree and its replacement acquiring the
    // port: the slot is empty, but the outgoing dev server may still be serving
    // until the reaper kills it. "No occupant" must not mean "safe".
    expect(isPortPublic([SLOT_PROJECT], 3000, () => null)).toBe(false);
  });

  it('is NOT public while the incoming occupant is still preparing', () => {
    expect(isPortPublic([SLOT_PROJECT], 3000,
      () => ({ kind: 'worktree', projectId: 'proj_1', jobId: 'j', branch: 'b' }))).toBe(false);
  });

  it('is public only once main actually holds the port', () => {
    expect(isPortPublic([SLOT_PROJECT], 3000, () => ({ kind: 'main', projectId: 'proj_1' }))).toBe(true);
  });

  it('leaves split-mode ports on the old rule (empty slot stays public)', () => {
    const split = {
      id: 'proj_2',
      tabs: [{ id: 't', type: 'browser' as const, url: 'http://localhost:4000', public: true }],
    } as any;
    expect(isPortPublic([split], 4000, () => null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// resolveProjectIdForPreviewPort — job claim first, project ownership second
// ---------------------------------------------------------------------------

function projectOn(partial: Partial<Project> & { id: string }): Project {
  return { serverId: 's1', name: 'P', tabs: null, ...partial } as Project;
}

function slotProject(id: string, port: number): Project {
  return projectOn({ id, previewMode: 'slot', previewBasePort: port });
}

function tabProject(id: string, url: string): Project {
  return projectOn({ id, tabs: [{ id: 'b1', type: 'browser', url }] as Project['tabs'] });
}

describe('resolveProjectIdForPreviewPort', () => {
  it('resolves a port claimed by an active job to that job’s project', () => {
    const jobs = [job({ id: 'j1', projectId: 'proj-job', previewPort: 3000 })];
    expect(resolveProjectIdForPreviewPort(jobs, [], 3000)).toBe('proj-job');
  });

  it('resolves a port with NO job but owned by a slot-mode project (main dev server)', () => {
    // The reported bug: a main-checkout preview has no job claiming its port,
    // so job-only resolution returned null and the widget could never inject.
    expect(resolveProjectIdForPreviewPort([], [slotProject('proj-main', 3000)], 3000))
      .toBe('proj-main');
  });

  it('resolves a port with no job but matching a project’s browser-tab URL', () => {
    expect(resolveProjectIdForPreviewPort([], [tabProject('proj-tab', 'http://localhost:5173')], 5173))
      .toBe('proj-tab');
  });

  it('matches a local browser tab that omits its port as port 80, as the app does', () => {
    expect(resolveProjectIdForPreviewPort([], [tabProject('proj-tab', 'http://localhost/x')], 80))
      .toBe('proj-tab');
  });

  it('an outside site\'s tab owns no local port', () => {
    expect(resolveProjectIdForPreviewPort([], [tabProject('proj-tab', 'https://app.example.com/x')], 443))
      .toBeNull();
  });

  it('lets a job’s claim beat a project’s when both match the port', () => {
    const jobs = [job({ id: 'j1', projectId: 'proj-job', previewPort: 3000 })];
    expect(resolveProjectIdForPreviewPort(jobs, [slotProject('proj-main', 3000)], 3000))
      .toBe('proj-job');
  });

  it('returns null when two DISTINCT projects match the same port (fail closed)', () => {
    const projects = [slotProject('proj-a', 3000), tabProject('proj-b', 'http://localhost:3000')];
    expect(resolveProjectIdForPreviewPort([], projects, 3000)).toBeNull();
  });

  it('still resolves when one project matches on BOTH signals (same project, not ambiguous)', () => {
    const both = projectOn({
      id: 'proj-a',
      previewMode: 'slot',
      previewBasePort: 3000,
      tabs: [{ id: 'b1', type: 'browser', url: 'http://localhost:3000' }] as Project['tabs'],
    });
    expect(resolveProjectIdForPreviewPort([], [both], 3000)).toBe('proj-a');
  });

  it('ignores archived jobs and falls back to the owning project', () => {
    const jobs = [job({ id: 'j1', projectId: 'proj-job', previewPort: 3000, archivedAt: 1000 })];
    expect(resolveProjectIdForPreviewPort(jobs, [slotProject('proj-main', 3000)], 3000))
      .toBe('proj-main');
  });

  it('returns null when an archived job is the only thing on the port', () => {
    const jobs = [job({ id: 'j1', projectId: 'proj-job', previewPort: 3000, archivedAt: 1000 })];
    expect(resolveProjectIdForPreviewPort(jobs, [], 3000)).toBeNull();
  });

  it('returns null for a falsy port and for a port nothing owns', () => {
    const projects = [slotProject('proj-a', 3000)];
    expect(resolveProjectIdForPreviewPort([], projects, null)).toBeNull();
    expect(resolveProjectIdForPreviewPort([], projects, 0)).toBeNull();
    expect(resolveProjectIdForPreviewPort([], projects, 9999)).toBeNull();
  });

  it('ignores a slot-mode project whose base port is unset', () => {
    const projects = [projectOn({ id: 'proj-a', previewMode: 'slot', previewBasePort: null })];
    expect(resolveProjectIdForPreviewPort([], projects, 3000)).toBeNull();
  });

  it('ignores non-browser tabs when matching a port', () => {
    const projects = [projectOn({
      id: 'proj-a',
      tabs: [{ id: 't1', type: 'terminal', command: 'npm run dev' }] as unknown as Project['tabs'],
    })];
    expect(resolveProjectIdForPreviewPort([], projects, 3000)).toBeNull();
  });

  it('matches a non-public browser tab too — this is identification, not authorization', () => {
    // isPortPublic decides EXPOSURE and requires `public: true`. Widget
    // injection happens behind an authenticated preview session, so it only
    // needs to know WHICH project owns the port.
    expect(resolveProjectIdForPreviewPort([], [tabProject('proj-tab', 'http://localhost:3000')], 3000))
      .toBe('proj-tab');
  });
});

// ---------------------------------------------------------------------------
// isPortPublic — Public is the project's own LOCAL page, nothing else on the machine
// ---------------------------------------------------------------------------

function projectWith(id: string, tabs: Project['tabs'], extra: Partial<Project> = {}): Project {
  return { id, serverId: 's1', name: id, tabs, ...extra } as Project;
}
const publicTab = (url: string) => ({ id: 'b', type: 'browser' as const, url, public: true });
const privateTab = (url: string) => ({ id: 'b', type: 'browser' as const, url });

describe('isPortPublic — only an address on this machine names a local port', () => {
  it('a public tab for an OUTSIDE site opens no local port', () => {
    // The app never routes these through the workspace (toProxyUrl leaves them alone), so "Public" on one says
    // nothing about what listens here on the same number.
    expect(isPortPublic([projectWith('a', [publicTab('https://example.com')])], 443)).toBe(false);
    expect(isPortPublic([projectWith('a', [publicTab('http://example.com')])], 80)).toBe(false);
    expect(isPortPublic([projectWith('a', [publicTab('https://staging.example.com:8443/admin')])], 8443)).toBe(false);
    expect(isPortPublic([projectWith('a', [publicTab('http://localhost.example.com:5432')])], 5432)).toBe(false);
    expect(isPortPublic([projectWith('a', [publicTab('http://10.0.0.5:6379')])], 6379)).toBe(false);
  });

  it('reads the address the way the app does when it builds the public link', () => {
    // packages/ui toProxyUrl: a bare port and a scheme-less localhost address both mean the local port.
    expect(isPortPublic([projectWith('a', [publicTab('localhost:5180')])], 5180)).toBe(true);
    expect(isPortPublic([projectWith('a', [publicTab('localhost:5180')])], 80)).toBe(false);
    expect(isPortPublic([projectWith('a', [publicTab('5180')])], 5180)).toBe(true);
    expect(isPortPublic([projectWith('a', [publicTab('http://127.0.0.1:5180/app?x=1')])], 5180)).toBe(true);
    expect(isPortPublic([projectWith('a', [publicTab('http://localhost')])], 80)).toBe(true);
  });

  it('an outside site is not what owns a local port either', () => {
    const projects = [
      projectWith('a', [privateTab('http://localhost:3000')]),
      projectWith('b', [privateTab('https://example.com:3000')]),
    ];
    expect(resolveProjectIdForPreviewPort([], projects, 3000)).toBe('a');
  });
});

describe('isPortPublic — Public belongs to the project that switched it on', () => {
  const A = projectWith('proj-A', [publicTab('http://localhost:5180')]);
  const B = projectWith('proj-B', [privateTab('http://localhost:5180')]);

  it('is NOT public while another project, which never made it public, uses the same port', () => {
    // Whichever of the two is running holds the port, and nothing says which: B's page must not be served to
    // strangers on the strength of A's switch.
    expect(isPortPublic([A, B], 5180)).toBe(false);
    expect(isPortPublic([B, A], 5180)).toBe(false);
  });

  it('is NOT public while another project pins its single preview to that port', () => {
    const pinned = projectWith('proj-C', [], { previewMode: 'slot', previewBasePort: 5180 } as Partial<Project>);
    expect(isPortPublic([A, pinned], 5180, () => ({ kind: 'main', projectId: 'proj-C' }))).toBe(false);
  });

  it('is public when every project using the port made it public', () => {
    const B2 = projectWith('proj-B', [publicTab('http://localhost:5180/other')]);
    expect(isPortPublic([A, B2], 5180)).toBe(true);
  });

  it('is public for the project whose main checkout verifiably holds the port, whoever else lists it', () => {
    expect(isPortPublic([A, B], 5180, () => ({ kind: 'main', projectId: 'proj-A' }))).toBe(true);
  });

  it('is NOT public when the main checkout holding the port is another project\'s', () => {
    expect(isPortPublic([A, B], 5180, () => ({ kind: 'main', projectId: 'proj-B' }))).toBe(false);
  });

  it('is NOT public while a job\'s preview is what runs on the port', () => {
    // A job's dev server is unreviewed branch code, of this project or any other.
    expect(isPortPublic([A], 5180, () => null, [job({ id: 'j1', projectId: 'proj-B', previewPort: 5180 })])).toBe(false);
    expect(isPortPublic([A], 5180, undefined, [job({ id: 'j1', projectId: 'proj-A', previewPort: 5180 })])).toBe(false);
  });

  it('an archived job\'s old port, or a job on another port, changes nothing', () => {
    expect(isPortPublic([A], 5180, () => null, [
      job({ id: 'j1', projectId: 'proj-B', previewPort: 5180, archivedAt: 1 }),
      job({ id: 'j2', projectId: 'proj-B', previewPort: 5181 }),
    ])).toBe(true);
  });
});
