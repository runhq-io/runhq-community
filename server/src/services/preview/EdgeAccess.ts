/**
 * Who this workspace's previews are served to, as the cloud API last said —
 * and the pass that says so at the edge.
 *
 * On a plan without public ports (RunHQ Free) a preview is for the
 * workspace's MEMBERS only: a signed-in session, nothing else. The two other
 * ways into the preview proxy — a port a project made public, and a staff
 * preview token (someone who is not a member of the workspace) — are closed.
 * On a plan with public ports nothing changes.
 *
 * The API says it on every registration and heartbeat answer (`edge`), so a
 * plan change reaches a running workspace within one heartbeat. Until it has
 * said, a workspace on someone's own computer is members-only (nothing may be
 * served to a stranger on the strength of a guess); one RunHQ runs is as it
 * always was — only paid plans have those.
 *
 * This is the workspace's half. On someone's own computer the machine is the
 * owner's, so the half that cannot be edited away is the preview edge's (the
 * preview-router Worker), which lets a stranger through only to a host that
 * shows it the API's signed pass — the one kept here and served at
 * {@link EDGE_PASS_PATH}.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Where the pass is served (read by the preview-router Worker: src/byod-access.ts). */
export const EDGE_PASS_PATH = '/.well-known/runhq-edge-pass';

/** A compact JWS: three base64url parts. What it says is the edge's to judge, not ours. */
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_PASS_CHARS = 4096;

export class EdgeAccess {
  private previews: 'members' | 'open' | null = null;
  private currentPass: string | null = null;
  private readonly listeners = new Set<() => void>();

  /** `onOwnComputer`: this workspace runs on someone's own computer (byod/hostIdentity.ts isByodHost). */
  constructor(private readonly opts: { onOwnComputer: boolean }) {}

  /** Whether previews are for the workspace's members only. */
  membersOnly(): boolean {
    return this.previews === null ? this.opts.onOwnComputer : this.previews === 'members';
  }

  /**
   * `check` as a way into the preview proxy for someone who is NOT a member (a public port, a staff preview
   * token): never while previews are members-only, whatever `check` would say.
   */
  forNonMembers<A extends unknown[]>(check: (...args: A) => boolean): (...args: A) => boolean {
    return (...args) => !this.membersOnly() && check(...args);
  }

  /** The pass to show the edge, or null when this host has none. */
  pass(): string | null {
    return this.currentPass;
  }

  /** Read a registration or heartbeat answer. One without the field (an older API) changes nothing. */
  noteCloudAnswer(body: unknown): void {
    const edge = (body as { edge?: { previews?: unknown; pass?: unknown } } | null)?.edge;
    if (!edge || (edge.previews !== 'members' && edge.previews !== 'open')) return;
    const before = this.membersOnly();
    this.previews = edge.previews;
    this.currentPass = edge.previews === 'open' && typeof edge.pass === 'string'
      && edge.pass.length <= MAX_PASS_CHARS && COMPACT_JWS.test(edge.pass) ? edge.pass : null;
    if (this.membersOnly() !== before) for (const listener of this.listeners) listener();
  }

  /** Called when {@link membersOnly} changes (to end what the old answer let in). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Answers a request for {@link EDGE_PASS_PATH}: the pass, or 404. True when
   * the request was this one. The pass is no secret — it opens nothing but
   * this host, to which whoever asks already has a connection.
   */
  servePass(req: IncomingMessage, res: ServerResponse): boolean {
    if ((req.url ?? '').split('?')[0] !== EDGE_PASS_PATH) return false;
    const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...headers, Allow: 'GET, HEAD' });
      res.end();
      return true;
    }
    const pass = this.currentPass;
    res.writeHead(pass ? 200 : 404, headers);
    res.end(req.method === 'HEAD' ? undefined : pass ?? 'no pass\n');
    return true;
  }
}
