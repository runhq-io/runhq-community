/**
 * Preview-page occupancy surface: the preview URL explains itself.
 *
 * A preview URL is team-shared and (in slot mode) STABLE across occupants, so
 * the page a visitor lands on may not be the ticket they came for. This
 * module makes the page itself the coordination surface:
 *
 *  1. `buildPreviewOccupancyScript` — the member-only `<head>` script the
 *     proxy injects into served HTML. It renders the branch badge (naming
 *     the occupant AND its owner), and, when the visitor's link carries a
 *     `__runhq_for=<jobId>` marker for a DIFFERENT ticket, an in-page popup:
 *     which ticket is currently being previewed (clickable title with the
 *     description expandable), who started it, how many are waiting — plus a
 *     take-over affordance. If the visitor's own preview recently ENDED
 *     here, the popup says so and why. With no marker, a visitor still gets
 *     a dismissible notice when the ticket that was serving this URL
 *     recently ended and main took the port back.
 *
 *     Take-over is deliberately a DEEP LINK into the RunHQ app's job page
 *     (its existing warned, CSRF-protected Preview flow), NOT an endpoint on
 *     the preview origin: the previewed app is unreviewed branch code that
 *     shares this origin and its cookies, so any cookie-authenticated
 *     mutation served here could be fired by the tenant page itself without
 *     a user gesture. The page keeps its magic with a READ-ONLY poll that
 *     reloads once the expected ticket actually takes the slot.
 *
 *  2. `createPreviewOccupancyApi` — the same-origin READ-ONLY endpoint the
 *     script talks to (`/__runhq-preview/state`), hooked into the proxy
 *     BEFORE upstream forwarding. Members only: the state payload names
 *     people and tickets. Anonymous/public/staff-token viewers get a bare
 *     401 and the injected script never reaches them in the first place
 *     (`memberOnlySetupScript` is session-gated).
 *
 *  3. `buildPreviewGonePage` — the page served instead of a bare 502 when the
 *     preview's port has no listener (split mode, or a crashed dev server):
 *     who was here, how it ended, when. Generic for non-members.
 *
 * Everything user-controlled (branch names, ticket titles/descriptions,
 * display names) is rendered via `textContent`/JSON-escaped literals — never
 * concatenated into HTML.
 */

import type * as http from 'node:http';
import type { PrPreviewStatus, PrPreviewStopReason } from '@runhq/server-protocol';
import { freedDetail } from '../services/prPreview/PreviewNotificationService.js';
import type { LastEndedOccupancy } from '../services/prPreview/PreviewSlotService.js';

/** Query-param a preview link carries to say WHICH ticket the opener meant. */
export const PREVIEW_FOR_PARAM = '__runhq_for';

/**
 * Embed a string as a JS string literal that is safe inside an inline
 * `<script>`. `JSON.stringify` alone is not enough: it leaves `<` untouched
 * (so `</script>` inside a value would end the element) and leaves
 * U+2028/U+2029 raw (line terminators in JS source, though legal in JSON).
 */
export function jsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Minimal HTML text escape for the gone page (attribute-free contexts). */
function htmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// State + takeover API (same-origin, member-only)
// ---------------------------------------------------------------------------

export interface PreviewOccupancyTicket {
  title: string;
  description: string | null;
}

export interface PreviewOccupancyState {
  current: {
    kind: 'main' | 'worktree';
    jobId: string | null;
    branch: string | null;
    status: PrPreviewStatus;
    startedByName: string | null;
    startedAt: number;
    ticket: PreviewOccupancyTicket | null;
  } | null;
  watchersCount: number;
  lastEnded: {
    jobId: string | null;
    branch: string | null;
    /** Ticket title of the ended job, when resolvable. */
    ticketTitle: string | null;
    reason: PrPreviewStopReason;
    /** Human sentence for the ending — titled, branch only as fallback. */
    detail: string;
    /** Label-free phrase for chip composition ("<chip> was stopped"). */
    endedSuffix: string;
    endedAt: number;
    startedByName: string | null;
  } | null;
  /** Present when the request carried ?for=<jobId>: the visitor's intent. */
  expected: {
    jobId: string;
    branch: string | null;
    ticketTitle: string | null;
    /** The job still exists and can be previewed. */
    known: boolean;
    isCurrent: boolean;
    /**
     * Deep link to the job's page in the RunHQ app — where take-over
     * actually happens (the app's own warned, CSRF-protected Preview flow).
     */
    openUrl: string | null;
  } | null;
}

export interface PreviewOccupancyApiDeps {
  slotService: {
    occupantForPort(port: number): {
      kind: 'main' | 'worktree'; projectId: string; jobId: string | null;
      branch: string | null; status: PrPreviewStatus;
      startedByUserId: string | null; startedByName: string | null; startedAt: number;
    } | null;
    lastEndedForPort(port: number): LastEndedOccupancy | null;
  };
  jobService: {
    get(id: string): { id: string; projectId: string; gitBranch?: string | null } | null;
  };
  /** Ticket title/description for a job, or null when it has none. Async: may hit the BE. */
  ticketForJob: (jobId: string) => Promise<PreviewOccupancyTicket | null>;
  watchCount: () => number;
  /** Deep link to a job's page in the RunHQ app; null when unbuildable. */
  jobPageUrl: (jobId: string, projectId: string) => string | null;
}

/**
 * Label-free ending phrase, appended after a styled title CHIP in the popup
 * ("<chip> was stopped"). The chip replaces quoted labels entirely — ticket
 * titles that themselves contain quotes made it impossible to see where the
 * title ended.
 */
function endedSuffixFor(reason: PrPreviewStopReason): string {
  switch (reason) {
    case 'manual':           return ' was stopped';
    case 'idle':             return ' went idle';
    case 'ttl':              return ' reached its time limit';
    case 'pr_closed':        return '\u2019s PR was merged or closed';
    case 'worktree_deleted': return '\u2019s worktree was removed';
    default:                 return ' ended';
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Returns a handler the preview proxy calls AFTER auth and port resolution,
 * BEFORE forwarding upstream. `true` = the request was ours and is answered.
 */
export function createPreviewOccupancyApi(deps: PreviewOccupancyApiDeps) {
  return async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    port: number,
    ctx: {
      sessionAuthenticated: boolean;
      user: { userId: string; userName: string | null; isOwner: boolean } | null;
    },
    /** Request path with any /preview-proxy/{port} prefix already stripped. */
    strippedPath?: string,
  ): Promise<boolean> {
    const raw = strippedPath ?? req.url ?? '/';
    const qIdx = raw.indexOf('?');
    const pathname = qIdx === -1 ? raw : raw.slice(0, qIdx);
    // READ-ONLY by design: no mutating endpoint may live on the preview
    // origin, because the previewed app itself runs there with the viewer's
    // ambient cookies (see the module doc).
    if (pathname !== '/__runhq-preview/state') {
      return false;
    }

    // Members only. The payload names teammates and tickets, and the script
    // that calls this is itself only injected for session-authenticated
    // members — an anonymous hit here is a probe, not a user.
    if (!ctx.sessionAuthenticated || !ctx.user) {
      sendJson(res, 401, { error: 'Workspace members only' });
      return true;
    }

    if (pathname === '/__runhq-preview/state' && req.method === 'GET') {
      const params = new URLSearchParams(qIdx === -1 ? '' : raw.slice(qIdx + 1));
      const forJobId = params.get('for');

      const occupant = deps.slotService.occupantForPort(port);
      const currentTicket = occupant?.jobId ? await deps.ticketForJob(occupant.jobId) : null;
      const ended = deps.slotService.lastEndedForPort(port);
      const endedTicket = ended?.jobId ? await deps.ticketForJob(ended.jobId) : null;

      let expected: PreviewOccupancyState['expected'] = null;
      if (forJobId) {
        const job = deps.jobService.get(forJobId);
        const ticket = job ? await deps.ticketForJob(forJobId) : null;
        expected = {
          jobId: forJobId,
          branch: job?.gitBranch ?? null,
          ticketTitle: ticket?.title ?? null,
          known: !!job?.gitBranch,
          isCurrent: occupant?.jobId === forJobId,
          openUrl: job ? deps.jobPageUrl(forJobId, job.projectId) : null,
        };
      }

      const state: PreviewOccupancyState = {
        current: occupant
          ? {
              kind: occupant.kind, jobId: occupant.jobId, branch: occupant.branch,
              status: occupant.status, startedByName: occupant.startedByName,
              startedAt: occupant.startedAt, ticket: currentTicket,
            }
          : null,
        watchersCount: deps.watchCount(),
        lastEnded: ended
          ? {
              jobId: ended.jobId, branch: ended.branch,
              ticketTitle: endedTicket?.title ?? null,
              reason: ended.reason,
              // Titled sentence — a branch id like ticket-e0000053 is
              // illegible; the ticket title is what a teammate recognises.
              detail: freedDetail(
                endedTicket?.title
                  ? `\u201c${endedTicket.title.slice(0, 60)}\u201d`
                  : ended.branch ?? 'the preview',
                ended.reason,
              ),
              endedSuffix: endedSuffixFor(ended.reason),
              endedAt: ended.endedAt, startedByName: ended.startedByName,
            }
          : null,
        expected,
      };
      sendJson(res, 200, state);
      return true;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  };
}

// ---------------------------------------------------------------------------
// Injected script (badge + occupancy popup)
// ---------------------------------------------------------------------------

export interface OccupancyScriptContext {
  /** Current occupant snapshot at serve time — the fetch refreshes it. */
  kind: 'main' | 'worktree';
  jobId: string | null;
  branch: string | null;
  /** Ticket/job title — what the badge shows; the branch id is the fallback. */
  ticketTitle: string | null;
  startedByName: string | null;
  /**
   * Prefix for the same-origin API ('' in subdomain mode,
   * '/preview-proxy/{port}' in path mode).
   */
  apiBase: string;
}

/** Build the inline `<script>` for the badge + occupancy popup. */
export function buildPreviewOccupancyScript(ctx: OccupancyScriptContext): string {
  // The baked context is a snapshot for the badge and the popup decision;
  // popup CONTENT always comes from the fresh /state fetch.
  const baked = jsStringLiteral(JSON.stringify({
    kind: ctx.kind, jobId: ctx.jobId, branch: ctx.branch,
    title: ctx.ticketTitle, by: ctx.startedByName, api: ctx.apiBase,
  }));
  const lines = [
    '<script>',
    '(function(){',
    "  'use strict';",
    '  if (window.__RUNHQ_PREVIEW_OCCUPANCY__) return;',
    '  window.__RUNHQ_PREVIEW_OCCUPANCY__ = true;',
    `  var CTX = JSON.parse(${baked});`,
    `  var FOR_PARAM = ${jsStringLiteral(PREVIEW_FOR_PARAM)};`,
    '  var expect = null;',
    '  try { expect = new URLSearchParams(location.search).get(FOR_PARAM); } catch (e) {}',
    '',
    '  function el(tag, css, text){',
    '    var n = document.createElement(tag);',
    '    if (css) n.style.cssText = css;',
    '    if (text != null) n.textContent = text;',
    '    return n;',
    '  }',
    '  function ago(ts){',
    '    var s = Math.max(0, Math.floor((Date.now() - ts) / 1000));',
    "    if (s < 60) return 'just now';",
    "    var m = Math.floor(s / 60); if (m < 60) return m + 'm ago';",
    "    var h = Math.floor(m / 60); if (h < 24) return h + 'h ago';",
    "    return Math.floor(h / 24) + 'd ago';",
    '  }',
    '',
    '  // ── badge: which worktree (and whose) am I looking at ──',
    '  function mountBadge(){',
    "    if (CTX.kind !== 'worktree' || !CTX.branch) return;",
    "    var key = '__runhq_preview_badge_dismissed';",
    '    try { if (sessionStorage.getItem(key) === CTX.branch) return; } catch (e) {}',
    "    var host = el('div', 'position:fixed;left:12px;bottom:12px;z-index:2147483647;');",
    "    var root = host.attachShadow({mode:'closed'});",
    "    var wrap = el('div', 'display:flex;align-items:center;gap:8px;padding:5px 10px;" +
      'border-radius:9999px;background:rgba(15,23,42,.92);border:1px solid rgba(148,163,184,.35);' +
      'color:#e2e8f0;font:500 12px/1.2 ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;' +
      "box-shadow:0 2px 10px rgba(0,0,0,.35);white-space:nowrap;');",
    "    wrap.appendChild(el('span', 'width:7px;height:7px;border-radius:9999px;background:#34d399;flex:none;'));",
    "    var label = el('span', 'max-width:42vw;overflow:hidden;text-overflow:ellipsis;',",
    '      // The ticket TITLE is what a teammate recognises; the branch id is',
    '      // only the fallback (and stays in the hover title for exactness).',
    "      'RunHQ preview \\u00b7 ' + (CTX.title || CTX.branch) + (CTX.by ? ' \\u00b7 ' + CTX.by : ''));",
    "    label.title = 'Branch ' + CTX.branch;",
    '    wrap.appendChild(label);',
    "    var close = el('button', 'all:unset;cursor:pointer;color:#94a3b8;font-size:14px;line-height:1;padding:0 2px;', '\\u00d7');",
    "    close.type = 'button';",
    "    close.setAttribute('aria-label', 'Hide the RunHQ preview badge');",
    '    close.onclick = function(){',
    '      try { sessionStorage.setItem(key, CTX.branch); } catch (e) {}',
    '      host.remove();',
    '    };',
    '    wrap.appendChild(close);',
    '    root.appendChild(wrap);',
    '    document.body.appendChild(host);',
    '  }',
    '',
    '  // ── occupancy popup: the page is not (or no longer) your ticket ──',
    '  // The intent marker must survive SPA behaviour: apps rewrite the URL',
    '  // (router redirects, history.replaceState) and strip unknown query',
    '  // params, so it is persisted per-tab and recovered on later loads.',
    '  try {',
    '    if (expect) sessionStorage.setItem(FOR_PARAM, expect);',
    '    else expect = sessionStorage.getItem(FOR_PARAM);',
    '  } catch (e) {}',
    '',
    '  function fetchState(cb){',
    "    var url = CTX.api + '/__runhq-preview/state' + (expect ? '?for=' + encodeURIComponent(expect) : '');",
    "    fetch(url, {credentials:'same-origin'}).then(function(r){ return r.ok ? r.json() : null; })",
    '      .then(cb).catch(function(){ cb(null); });',
    '  }',
    '  function occId(state){',
    "    return state && state.current ? state.current.kind + ':' + (state.current.jobId || 'main') + ':' + state.current.startedAt : 'none';",
    '  }',
    '  // Titles render as CHIPS, never quoted text: titles containing quotes',
    '  // made it impossible to see where the title ended.',
    '  function chip(text){',
    "    return el('span', 'display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;" +
      'white-space:nowrap;vertical-align:bottom;background:rgba(51,65,85,.65);border:1px solid rgba(148,163,184,.3);' +
      "border-radius:6px;padding:0 6px;color:#f1f5f9;font-weight:600;', text);",
    '  }',
    '',
    '  // Take-over reload watch (single-flight, generation-guarded, bounded).',
    '  var watchTimer = null, watchGen = 0, watchInFlight = false;',
    '  function stopReloadWatch(){',
    '    if (watchTimer){ clearInterval(watchTimer); watchTimer = null; }',
    '    watchGen++;',
    '  }',
    '  function startReloadWatch(){',
    '    if (watchTimer) return;',
    '    var began = Date.now();',
    '    var gen = ++watchGen;',
    '    watchTimer = setInterval(function(){',
    '      if (gen !== watchGen) return;',
    '      if (Date.now() - began > 15*60*1000){ stopReloadWatch(); return; }',
    '      if (document.hidden || watchInFlight) return;',
    '      watchInFlight = true;',
    '      fetchState(function(s2){',
    '        watchInFlight = false;',
    '        if (gen !== watchGen) return;',
    '        if (!s2 || !s2.expected) return;',
    "        if (s2.expected.isCurrent && s2.current && s2.current.status === 'ready'){",
    '          stopReloadWatch();',
    '          location.reload();',
    '        }',
    '      });',
    '    }, 2500);',
    "    window.addEventListener('pagehide', stopReloadWatch);",
    '  }',
    '',
    '  var popupHost = null;',
    '  function decidePopup(state, changedLive){',
    '    if (!state) return;',
    '    var mismatch = !!(expect && state.expected && !state.expected.isCurrent);',
    '    // Without a marker: only speak up when the ticket that WAS serving',
    '    // this URL ended recently and the resting main app took it back.',
    '    var endedNotice = !expect && state.lastEnded && state.current && ' +
      "state.current.kind === 'main' && (Date.now() - state.lastEnded.endedAt) < 24*60*60*1000;",
    '    if (!mismatch && !endedNotice && !changedLive) return;',
    "    var variant = changedLive ? 'changed' : (mismatch ? 'mismatch' : 'ended');",
    '    // Dismissal is per OCCUPANCY: a fresh takeover must re-notify even if',
    '    // an earlier notice about the same ticket was dismissed in this tab.',
    "    var dismissKey = '__runhq_preview_notice_' + variant + ':' + (expect || '') + ':' + occId(state);",
    '    try { if (sessionStorage.getItem(dismissKey)) return; } catch (e) {}',
    '    if (popupHost){ popupHost.remove(); popupHost = null; }',
    '',
    "    var host = el('div', 'position:fixed;inset:0;z-index:2147483646;');",
    '    popupHost = host;',
    "    var root = host.attachShadow({mode:'closed'});",
    "    var overlay = el('div', 'position:fixed;inset:0;background:rgba(2,6,23,.55);display:flex;align-items:center;justify-content:center;padding:16px;');",
    "    var card = el('div', 'max-width:460px;width:100%;background:#0f172a;border:1px solid rgba(148,163,184,.35);" +
      'border-radius:12px;padding:18px;color:#e2e8f0;font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;' +
      "box-shadow:0 8px 40px rgba(0,0,0,.5);');",
    '    function dismiss(){',
    '      try { sessionStorage.setItem(dismissKey, String(Date.now())); } catch (e) {}',
    '      host.remove(); popupHost = null;',
    '    }',
    '',
    "    var headline = variant === 'changed' ? 'This preview just changed'",
    "      : variant === 'mismatch' ? 'This URL is previewing a different ticket'",
    "      : 'The preview you visited has ended';",
    "    card.appendChild(el('div', 'font-weight:600;font-size:15px;margin-bottom:12px;', headline));",
    '',
    '    // What ended, when the visitor came for it (or it served this URL).',
    '    if (state.lastEnded && (!expect ? true : state.lastEnded.jobId === expect)) {',
    "      var endedRow = el('div', 'margin-bottom:2px;color:#e2e8f0;');",
    "      endedRow.appendChild(chip(state.lastEnded.ticketTitle || state.lastEnded.branch || 'the preview'));",
    "      endedRow.appendChild(document.createTextNode(state.lastEnded.endedSuffix || ' ended'));",
    '      card.appendChild(endedRow);',
    "      var endedMeta = 'ended ' + ago(state.lastEnded.endedAt)" +
      " + (state.lastEnded.startedByName ? ' \\u00b7 started by ' + state.lastEnded.startedByName : '');",
    "      card.appendChild(el('div', 'color:#64748b;font-size:12px;margin-bottom:12px;', endedMeta));",
    '    }',
    '',
    '    // What is serving THIS URL right now: main checkout or another ticket.',
    "    var now = el('div', 'margin-bottom:12px;');",
    "    now.appendChild(el('div', 'font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#94a3b8;margin-bottom:3px;', 'Now serving'));",
    "    if (state.current && state.current.kind === 'worktree') {",
    "      var curRow = el('div', '');",
    "      curRow.appendChild(chip((state.current.ticket && state.current.ticket.title) || state.current.branch || 'a worktree'));",
    '      now.appendChild(curRow);',
    "      var curMeta = (state.current.startedByName ? 'started by ' + state.current.startedByName + ' \\u00b7 ' : '') + ago(state.current.startedAt)" +
      " + (state.watchersCount > 0 ? ' \\u00b7 ' + state.watchersCount + ' waiting' : '');",
    "      now.appendChild(el('div', 'color:#64748b;font-size:12px;margin-top:2px;', curMeta));",
    '      if (state.current.ticket && state.current.ticket.description) {',
    "        var det = document.createElement('details');",
    "        det.style.cssText = 'margin-top:6px;';",
    "        var sum = el('summary', 'cursor:pointer;color:#7dd3fc;font-size:12px;', 'Show ticket description');",
    '        det.appendChild(sum);',
    "        det.appendChild(el('div', 'margin-top:6px;color:#cbd5e1;font-size:12px;white-space:pre-wrap;max-height:160px;overflow:auto;', state.current.ticket.description));",
    '        now.appendChild(det);',
    '      }',
    "    } else if (state.current && state.current.kind === 'main') {",
    "      now.appendChild(el('div', 'color:#e2e8f0;', 'The main checkout'));",
    '    } else {',
    "      now.appendChild(el('div', 'color:#e2e8f0;', 'Nothing. The slot is free.'));",
    '    }',
    '    card.appendChild(now);',
    '',
    "    var actions = el('div', 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;align-items:center;');",
    '    if (mismatch && state.expected && state.expected.known && state.expected.openUrl) {',
    '      // Take-over happens in the RunHQ APP, never from this origin: the',
    "      // previewed app itself runs here and could fire any same-origin",
    "      // mutation with the visitor's cookies.",
    "      var takeLink = document.createElement('a');",
    '      takeLink.href = state.expected.openUrl;',
    "      takeLink.target = '_blank';",
    "      takeLink.rel = 'noopener noreferrer';",
    "      takeLink.style.cssText = 'background:#b45309;color:#fff;padding:7px 12px;border-radius:8px;font-weight:600;text-decoration:none;';",
    "      takeLink.textContent = 'Take over in RunHQ \\u2197';",
    "      var hint = el('div', 'color:#94a3b8;font-size:12px;flex:1 1 100%;'," +
      " 'Starting your preview there stops the current one. This page reloads when yours is ready.');",
    '      takeLink.onclick = function(){ startReloadWatch(); };',
    '      actions.appendChild(hint);',
    '      actions.appendChild(takeLink);',
    '    }',
    "    if (variant === 'changed') {",
    '      // An SPA keeps running the OLD frontend in memory while the backend',
    '      // under this origin now serves the new occupant. Reloading is the',
    '      // only correct fix, so offer it explicitly.',
    "      var reloadBtn = el('button', 'all:unset;cursor:pointer;background:#1d4ed8;color:#fff;padding:7px 12px;border-radius:8px;font-weight:600;', 'Reload this page');",
    "      reloadBtn.type = 'button';",
    '      reloadBtn.onclick = function(){ location.reload(); };',
    '      actions.appendChild(reloadBtn);',
    '    }',
    "    var dismissBtn = el('button', 'all:unset;cursor:pointer;color:#94a3b8;padding:7px 12px;border-radius:8px;border:1px solid rgba(148,163,184,.35);', 'Dismiss');",
    "    dismissBtn.type = 'button';",
    '    dismissBtn.onclick = dismiss;',
    '    actions.appendChild(dismissBtn);',
    '    card.appendChild(actions);',
    '',
    '    overlay.appendChild(card);',
    '    overlay.onclick = function(e){ if (e.target === overlay) dismiss(); };',
    '    root.appendChild(overlay);',
    '    document.body.appendChild(host);',
    '  }',
    '',
    '  // Live occupancy watch: an SPA never reloads on its own, so its frontend',
    '  // can silently outlive the preview that served it while the backend on',
    '  // this origin switches to another ticket. Poll the identity (visible',
    '  // tabs only) and surface the change with a reload prompt.',
    '  var seenOcc = null;',
    '  function startOccupancyWatch(){',
    '    setInterval(function(){',
    '      if (document.hidden) return;',
    '      fetchState(function(st){',
    '        if (!st) return;',
    '        var id = occId(st);',
    '        if (seenOcc && id !== seenOcc){',
    '          seenOcc = id;',
    '          decidePopup(st, true);',
    '        } else if (!seenOcc) { seenOcc = id; }',
    '      });',
    '    }, 15000);',
    '  }',
    '',
    '  function boot(){',
    '    if (!document.body) return;',
    '    mountBadge();',
    '    fetchState(function(st){',
    '      if (st) seenOcc = occId(st);',
    '      decidePopup(st, false);',
    '      startOccupancyWatch();',
    '    });',
    '  }',
    "  if (document.readyState === 'loading') {",
    "    document.addEventListener('DOMContentLoaded', boot);",
    '  } else {',
    '    boot();',
    '  }',
    '})();',
    '</script>',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Gone page (no listener on the port)
// ---------------------------------------------------------------------------

/** What the gone page is explaining: a past ending, or a live-but-dead occupant. */
export type PreviewGoneContext =
  | { kind: 'ended'; ended: LastEndedOccupancy; ticketTitle: string | null }
  | {
      /** A tracked occupant holds the port but its dev server isn't answering. */
      kind: 'crashed';
      branch: string | null;
      ticketTitle: string | null;
      startedByName: string | null;
    }
  | null;

/**
 * Full HTML for "this preview isn't running" — served instead of a bare 502
 * when the port has no listener. `memberView` gates every detail: anonymous
 * visitors on a public URL get the generic sentence only.
 */
export function buildPreviewGonePage(
  ctx: PreviewGoneContext,
  memberView: boolean,
): string {
  const style =
    'font-family:ui-sans-serif,system-ui,sans-serif;background:#0f172a;color:#e2e8f0;' +
    'display:flex;align-items:center;justify-content:center;height:100vh;margin:0';
  let detail = '';
  if (memberView && ctx?.kind === 'crashed') {
    // The CURRENT occupant's story, not a stale predecessor's: the port is
    // held by a live preview whose dev server stopped answering. Titled —
    // the ticket title is legible where a branch id is not.
    const label = ctx.ticketTitle ? `\u201c${ctx.ticketTitle.slice(0, 60)}\u201d` : ctx.branch;
    const what = label ? `The preview of <b>${htmlEscape(label)}</b>` : 'The current preview';
    const who = ctx.startedByName ? ` It was started by ${htmlEscape(ctx.startedByName)}.` : '';
    detail =
      `<p style="color:#94a3b8;max-width:32rem">${what} is still holding this URL but its dev server ` +
      `isn’t responding.${who}</p>` +
      `<p style="color:#94a3b8">Check its logs from the Preview controls in RunHQ, or restart it there.</p>`;
  } else if (memberView && ctx?.kind === 'ended') {
    const ended = ctx.ended;
    const label = ctx.ticketTitle ? `\u201c${ctx.ticketTitle.slice(0, 60)}\u201d` : ended.branch;
    const what = label ? `The preview of <b>${htmlEscape(label)}</b>` : 'The preview';
    const why = htmlEscape(freedDetail(label ?? 'it', ended.reason));
    const who = ended.startedByName ? ` It was started by ${htmlEscape(ended.startedByName)}.` : '';
    const when = new Date(ended.endedAt).toISOString();
    detail =
      `<p style="color:#94a3b8;max-width:32rem">${what} is no longer running. ${why} ` +
      `(<time datetime="${when}">${htmlEscape(when.replace('T', ' ').slice(0, 16))} UTC</time>).${who}</p>` +
      `<p style="color:#94a3b8">Start it again from its ticket in RunHQ, or take the slot over from your own ticket's Preview button.</p>`;
  }
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>Preview not running</title></head>` +
    `<body style="${style}"><div style="text-align:center;padding:24px">` +
    `<h1 style="font-size:20px;margin-bottom:8px">This preview isn’t running</h1>` +
    (detail || `<p style="color:#94a3b8">Nothing is being served at this address right now.</p>`) +
    `</div></body></html>`
  );
}
