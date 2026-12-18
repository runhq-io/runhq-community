import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createPreviewDiagnosticsRoutes } from './preview-diagnostics.js';
import type { RouteDeps, Variables } from './deps.js';
import type { PreviewBootReport } from '@runhq/server-protocol';

function makeApp(over: Partial<RouteDeps> = {}) {
  const previewBootReporter = { latest: vi.fn(() => null as PreviewBootReport | null) };
  const baselineManager = { stop: vi.fn() };
  const deps = {
    config: { authMode: 'none', serverId: 'ws' } as never,
    roleService: {} as never,
    previewBootReporter,
    baselineManager,
    ...over,
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.route('', createPreviewDiagnosticsRoutes(deps));
  return { app, previewBootReporter, baselineManager };
}

describe('preview diagnostics routes', () => {
  describe('GET /projects/:projectId/preview/diagnostics', () => {
    it('returns the explicit empty-state shape (never 404) when no boot has happened', async () => {
      const { app } = makeApp();
      const res = await app.request('/projects/p1/preview/diagnostics');
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toEqual({
        success: true,
        data: { projectId: 'p1', stages: [], ok: null, startedAt: null, finishedAt: null, kind: null },
      });
    });

    it('passes through the latest report from the reporter', async () => {
      const report: PreviewBootReport = {
        projectId: 'p1',
        kind: 'baseline',
        startedAt: 100,
        finishedAt: 200,
        ok: true,
        stages: [{ stage: 'resolve_branch', status: 'pass', at: 100 }],
      };
      const previewBootReporter = { latest: vi.fn(() => report as PreviewBootReport | null) };
      const { app } = makeApp({ previewBootReporter } as never);
      const res = await app.request('/projects/p1/preview/diagnostics');
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual(report);
      expect(previewBootReporter.latest).toHaveBeenCalledWith('p1');
    });

    it('403s without manage_project permission', async () => {
      const { app } = makeApp({
        config: { authMode: 'token', serverId: 'ws' } as never,
        roleService: { resolveAgentPermissions: vi.fn(() => ({})) } as never,
      });
      const res = await app.request('/projects/p1/preview/diagnostics');
      expect(res.status).toBe(403);
    });

    it('503s when the reporter is unavailable', async () => {
      const { app } = makeApp({ previewBootReporter: undefined } as never);
      const res = await app.request('/projects/p1/preview/diagnostics');
      expect(res.status).toBe(503);
    });
  });

});
