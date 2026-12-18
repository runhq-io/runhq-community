import * as fs from 'fs';
import * as path from 'path';
import { Hono } from 'hono';
import type { ClientLongFrameDragContext, ClientLongFrameReport, ClientLongFrameScript, ClientMainThreadHangReport } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import type { LogService } from '../../services/LogService.js';

/** Largest client diagnostic accepted, in bytes of JSON. A report is ~2 KB. */
export const MAX_CLIENT_DIAGNOSTIC_BYTES = 32 * 1024;
/** Scripts kept per long-frame report; the client sends its longest first. */
const MAX_CLIENT_LONG_FRAME_SCRIPTS = 12;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numberOrNull = (v: unknown): number | null => (isFiniteNumber(v) ? v : null);
const str = (v: unknown, max = 512): string => (typeof v === 'string' ? v.slice(0, max) : '');

/**
 * The report as the log will hold it: every field typed and bounded, nothing
 * the client sent taken on trust. Returns null when the body is not a
 * long-frame report at all.
 */
export function parseClientLongFrameReport(raw: unknown): ClientLongFrameReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isFiniteNumber(r.duration) || r.duration < 0) return null;
  const scripts: ClientLongFrameScript[] = (Array.isArray(r.scripts) ? r.scripts : [])
    .slice(0, MAX_CLIENT_LONG_FRAME_SCRIPTS)
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
    .map((s) => ({
      invoker: str(s.invoker),
      invokerType: str(s.invokerType, 64),
      sourceURL: str(s.sourceURL, 1024),
      sourceFunctionName: str(s.sourceFunctionName),
      sourceCharPosition: numberOrNull(s.sourceCharPosition) ?? -1,
      duration: numberOrNull(s.duration) ?? 0,
      forcedStyleAndLayoutDuration: numberOrNull(s.forcedStyleAndLayoutDuration) ?? 0,
      pauseDuration: numberOrNull(s.pauseDuration) ?? 0,
    }));
  return {
    duration: r.duration,
    blockingDuration: numberOrNull(r.blockingDuration) ?? 0,
    renderStartOffset: numberOrNull(r.renderStartOffset),
    styleAndLayoutStartOffset: numberOrNull(r.styleAndLayoutStartOffset),
    firstUIEventOffset: numberOrNull(r.firstUIEventOffset),
    scripts,
    drag: parseDragContext(r.drag),
    route: str(r.route, 1024),
    userAgent: str(r.userAgent, 512),
    at: numberOrNull(r.at) ?? Date.now(),
  };
}

/** The drag context as the log will hold it; null unless the phase is one we know. */
function parseDragContext(raw: unknown): ClientLongFrameDragContext | null {
  const d = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const phase = d?.phase === 'dragging' || d?.phase === 'dropped' ? d.phase : null;
  return d && phase ? { phase, source: str(d.source, 256), sinceStartMs: numberOrNull(d.sinceStartMs) ?? 0 } : null;
}

/**
 * A main-thread hang as the client's watchdog worker reports it (see the
 * client's `mainThreadWatchdog`), bounded like the long-frame report.
 * Returns null when the body is not a hang report at all.
 */
export function parseClientMainThreadHangReport(raw: unknown): ClientMainThreadHangReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const phase = r.phase === 'hung' || r.phase === 'recovered' ? r.phase : null;
  if (!phase) return null;
  if (!isFiniteNumber(r.unresponsiveMs) || r.unresponsiveMs < 0) return null;
  return {
    phase,
    unresponsiveMs: r.unresponsiveMs,
    drag: parseDragContext(r.drag),
    route: str(r.route, 1024),
    userAgent: str(r.userAgent, 512),
    lastAliveAt: numberOrNull(r.lastAliveAt) ?? Date.now() - r.unresponsiveMs,
  };
}

const describeDrag = (drag: ClientLongFrameDragContext | null): string => (drag ? ` (${drag.phase}: ${drag.source})` : '');

export function createLogRoutes(deps: RouteDeps & { logService?: LogService }): Hono<{ Variables: Variables }> {
  const { logService, config, roleService } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);
  const api = new Hono<{ Variables: Variables }>();

  /**
   * The server's own log: process lifecycle, sessions and coders ending (with their stderr), job ids. Administrators
   * only. A row that names a private browser job's content (its id, its channel / agent, a session of it — anywhere
   * in its details) is dropped for everyone it is not theirs to read, administrators included (JobPrivacy.filterMessage,
   * the same deny-by-default walk every WebSocket send gets).
   */
  api.get('/logs', (c) => {
    if (!logService) return c.json({ success: false, error: 'Log service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const limit = parseInt(c.req.query('limit') || '200', 10);
    const before = c.req.query('before') ? parseInt(c.req.query('before')!, 10) : undefined;
    const category = c.req.query('category') as any || undefined;

    const logs = logService.list({ limit: Math.min(limit, 500), before, category });
    const privacy = deps.jobPrivacy;
    if (!privacy?.hasPrivateJobs()) return c.json({ success: true, data: logs });
    const viewer = c.get('userId');
    const visible = logs.filter((row) => {
      let details: unknown = row.details;
      try {
        details = row.details ? JSON.parse(row.details) : null;
      } catch {
        // Unparseable: walked as the string it is.
      }
      if (privacy.filterMessage({ type: 'server:log', row: { ...row, details } }, viewer) === null) return false;
      // An id inside a sentence ("Coder for job_x exited: …") is no whole value the walk above sees: the row's whole
      // text is scanned for any private job's ids too.
      return privacy.privateJobsMentionedIn(JSON.stringify(row)).every((jobId) => privacy.canSee(viewer, jobId));
    });
    return c.json({ success: true, data: visible });
  });

  // A freeze the client observed on itself: a main-thread stall that ended
  // (`long-frame`, from the client's `longFrameReporter`, naming the scripts
  // that ran) or a main thread that stopped answering its watchdog
  // (`main-thread-hang`, from the `mainThreadWatchdog` worker, sent while the
  // hang is on). Persisted under the `browser` category so "the client
  // froze" can be read back with `GET /api/logs?category=browser` instead of
  // reconstructed from memory. Any authenticated member may report — the
  // bearer middleware already gates the route — and the body is bounded and
  // re-validated field by field before it touches the log.
  api.post('/logs/client', async (c) => {
    if (!logService) return c.json({ success: false, error: 'Log service not available' }, 503);
    const text = await c.req.text();
    if (text.length > MAX_CLIENT_DIAGNOSTIC_BYTES) return c.json({ success: false, error: 'Report too large' }, 413);
    let body: { kind?: unknown; report?: unknown };
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ success: false, error: 'Invalid JSON' }, 400);
    }
    const attribution = { userId: c.get('userId'), userName: c.get('userName') };
    if (body?.kind === 'long-frame') {
      const report = parseClientLongFrameReport(body.report);
      if (!report) return c.json({ success: false, error: 'Invalid long-frame report' }, 400);
      logService.warn('browser', `Client long frame ${Math.round(report.duration)} ms${describeDrag(report.drag)}`, { ...report, ...attribution });
      return c.json({ success: true });
    }
    if (body?.kind === 'main-thread-hang') {
      const report = parseClientMainThreadHangReport(body.report);
      if (!report) return c.json({ success: false, error: 'Invalid main-thread-hang report' }, 400);
      const ms = Math.round(report.unresponsiveMs);
      const message = report.phase === 'hung'
        ? `Client main thread unresponsive for ${ms} ms and counting${describeDrag(report.drag)}`
        : `Client main thread recovered after ${ms} ms${describeDrag(report.drag)}`;
      logService.warn('browser', message, { ...report, ...attribution });
      return c.json({ success: true });
    }
    return c.json({ success: false, error: 'Unknown diagnostic kind' }, 400);
  });

  // Restart history — reads the persistent JSONL log written by entrypoint.sh and server shutdown hooks
  api.get('/restart-history', (c) => {
    const limit = parseInt(c.req.query('limit') || '50', 10);
    const restartLogPath = path.join(config.dataDir, 'restart-history.jsonl');

    if (!fs.existsSync(restartLogPath)) {
      return c.json({ success: true, data: [], totalEntries: 0 });
    }

    try {
      const lines = fs.readFileSync(restartLogPath, 'utf-8').trim().split('\n').filter(Boolean);
      const entries = lines
        .map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(Boolean);

      // Group boot + shutdown events into restart cycles for easier reading
      const cycles: Array<{ boot: any; shutdown: any | null; cause: string }> = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.event === 'boot') {
          // Look for a shutdown event that follows this boot (before the next boot)
          let shutdown = null;
          if (i + 1 < entries.length && entries[i + 1].event === 'shutdown') {
            shutdown = entries[i + 1];
          }

          // Determine cause based on the shutdown that happened BEFORE this boot
          let cause = 'unknown';
          if (cycles.length === 0 && i === 0) {
            cause = 'initial_boot';
          } else {
            const prevCycle = cycles[cycles.length - 1];
            if (prevCycle?.shutdown) {
              const reason = prevCycle.shutdown.reason;
              const signal = prevCycle.shutdown.signal;
              if (reason === 'graceful_shutdown' && signal === 'SIGTERM') cause = 'deploy_or_scale';
              else if (reason === 'graceful_shutdown' && signal === 'SIGINT') cause = 'manual_stop';
              else if (reason === 'uncaught_exception') cause = `crash: ${prevCycle.shutdown.error || 'unknown'}`;
              else if (reason === 'unhandled_rejection') cause = `promise_rejection: ${prevCycle.shutdown.error || 'unknown'}`;
              else cause = reason || 'unknown';
            } else {
              cause = 'oom_kill_or_force_stop';
            }
          }

          cycles.push({ boot: entry, shutdown, cause });
        }
      }

      // Return most recent first, limited
      const recent = cycles.reverse().slice(0, Math.min(limit, 100));

      return c.json({
        success: true,
        data: recent,
        totalEntries: entries.length,
        totalRestartCycles: cycles.length,
      });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  return api;
}
