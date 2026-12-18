import { describe, it, expect, vi } from 'vitest';
import { startPreviewServices, serviceChannelId } from './previewServices.js';

function makeDeps(projects: any[]) {
  const created: any[] = [];
  const written: Array<[string, string]> = [];
  const existing = new Map<string, Array<{ id: string; commandId?: string }>>();
  let n = 1;
  return {
    serverId: 'srv_1',
    projectService: { list: vi.fn(() => projects) } as any,
    terminalManager: {
      getSessionsForAgent: vi.fn((a: string) => existing.get(a) ?? []),
      createSession: vi.fn((agentId: string, opts: any) => {
        created.push({ agentId, ...opts });
        const id = `svc-term-${n++}`;
        existing.set(agentId, [...(existing.get(agentId) ?? []), { id, commandId: opts?.commandId }]);
        return id;
      }),
      write: vi.fn((id: string, d: string) => { written.push([id, d]); }),
    } as any,
    created,
    written,
  };
}

const PROJ = {
  id: 'proj_1',
  startingFolder: '/app/data/home/myproj',
  previewServices: [
    { id: 'svc_pg', name: 'Postgres', command: 'pg_ctlcluster 15 main start' },
    { id: 'svc_ch', name: 'ClickHouse', command: 'clickhouse-server --daemon' },
  ],
};

describe('startPreviewServices', () => {
  it('starts each service once, in the project folder, tagged as a service', () => {
    const d = makeDeps([PROJ]);
    const res = startPreviewServices(d);
    expect(res.started).toEqual(['svc_pg', 'svc_ch']);
    expect(d.created).toHaveLength(2);
    expect(d.created[0]).toMatchObject({
      agentId: 'preview-services:proj_1',
      cwd: '/app/data/home/myproj',
      source: 'preview-service',
      commandId: 'preview-service:svc_pg',
      label: 'Postgres',
    });
    expect(d.written[0][1]).toContain('pg_ctlcluster 15 main start');
  });

  it('is idempotent — a second call starts nothing', () => {
    const d = makeDeps([PROJ]);
    startPreviewServices(d);
    const res = startPreviewServices(d);
    expect(res.started).toEqual([]);
    expect(res.skipped).toEqual(['svc_pg', 'svc_ch']);
    expect(d.created).toHaveLength(2); // not four Postgres processes
  });

  it('ignores projects with no services', () => {
    const d = makeDeps([{ id: 'proj_2', startingFolder: '/x', previewServices: null }]);
    expect(startPreviewServices(d).started).toEqual([]);
    expect(d.created).toHaveLength(0);
  });

  it('starts services regardless of preview mode', () => {
    // A daemon is a daemon; the split/slot distinction is about preview
    // processes, not about what the project's app depends on.
    const d = makeDeps([{ ...PROJ, previewMode: 'split' }]);
    expect(startPreviewServices(d).started).toHaveLength(2);
  });

  it('starts services for every project on the workspace', () => {
    const d = makeDeps([
      PROJ,
      { id: 'proj_2', startingFolder: '/other', previewServices: [{ id: 'svc_redis', command: 'redis-server' }] },
    ]);
    const res = startPreviewServices(d);
    expect(res.started).toEqual(['svc_pg', 'svc_ch', 'svc_redis']);
    expect(d.created[2]).toMatchObject({ agentId: 'preview-services:proj_2', cwd: '/other' });
  });

  it('owns a channel id that no preview slot ever addresses', () => {
    // The isolation guarantee is structural: PreviewSlotService spawns onto the
    // job channel or `preview-slot:<projectId>`, never this.
    expect(serviceChannelId('proj_1')).toBe('preview-services:proj_1');
  });
});

describe('duplicate service ids', () => {
  it('starts a repeated id only once within the same pass', () => {
    const d = makeDeps([{
      id: 'proj_1', startingFolder: '/x',
      previewServices: [
        { id: 'svc_pg', command: 'pg_ctlcluster 15 main start' },
        { id: 'svc_pg', command: 'pg_ctlcluster 15 main start' },
      ],
    }]);
    const res = startPreviewServices(d);
    expect(res.started).toEqual(['svc_pg']);
    expect(d.created).toHaveLength(1); // not two Postgres processes
  });
});
