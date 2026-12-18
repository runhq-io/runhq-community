/**
 * Deny by default: every request to the workspace server whose path
 * parameters, query or JSON body name a browser job's content — a job, its channel / agent, one of its terminal or
 * coder sessions, its task, a workflow run or conversation of it, a branch it held, a port it serves — is refused to
 * anyone that job is not theirs to read (GET / HEAD, and the writes HTTP_ATTEMPTS calls 'read': JobPrivacy.canSee),
 * stop ('stop': canStop) or act on (anything else: canAct, which reports the refused attempt), unless the route is
 * registered as deciding that id itself (http/privacyRegistry.ts, `owns`).
 *
 * Registered on the root app AFTER the API's authentication (so it sees who is asking) and BEFORE every route, so a
 * route added later is covered with no change here; the registry test (privacy.registry.test.ts) fails the build for
 * any route nobody classified. Pull request numbers cannot be resolved here (GitHub knows their head): every route
 * keyed by one must handle privacy itself, and the registry test enforces that too.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { JobPrivacyError, ONLY_ITS_MEMBER, type JobActAttempt } from '../services/privacy/JobPrivacy.js';
import { httpDoors, ownedKinds, proseFields, routeKey, type DoorAttempt, type GuardedIdKind, type HttpDoors } from './privacyRegistry.js';

export interface PrivacyGuardDeps {
  privacy: {
    hasPrivateJobs(): boolean;
    canSee(userId: string | null | undefined, jobId: string): boolean;
    canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean;
    canStop(userId: string | null | undefined, jobId: string): boolean;
    privateJobOf(id: string | null | undefined): string | null;
    privateJobsOfTodo(todoId: string | null | undefined): string[];
    privateJobsOnBranch(branch: string | null | undefined): string[];
    /** The private jobs' unguessable ids (their own and their channels'), for a scan of any body text. */
    privateContentTokens?(): Array<{ jobId: string; token: string }>;
    /** The private job a chat message was posted in (JobPrivacy.privateJobOfMessage). */
    privateJobOfMessage?(messageId: string | null | undefined): string | null;
  };
  /** The job a workflow run belongs to. */
  jobOfRun?(runId: string): string | null;
  /** The job a coder conversation belongs to. */
  jobOfConversation?(conversationId: string): string | null;
  /** The jobs a preview port belongs to (services/preview/PreviewPortPrivacy.ts). */
  jobsOfPort?(port: number): Iterable<string>;
}

/** How a named value is resolved to the private jobs it may be, by the name it is carried under. */
type IdKind = GuardedIdKind;

export const KEY_KINDS: Readonly<Record<string, IdKind>> = {
  id: 'content', jobId: 'content', agentId: 'content', channelId: 'content', agentChannelId: 'content', jobChannelId: 'content',
  instanceId: 'content', sessionId: 'content', terminalId: 'content', chatId: 'content',
  todoId: 'todo', taskId: 'todo', todoIds: 'todo',
  runId: 'run',
  conversationId: 'conversation', claudeSessionId: 'conversation', threadId: 'conversation',
  branch: 'branch', branches: 'branch', headRef: 'branch', headBranch: 'branch', gitBranch: 'branch',
  port: 'port', previewPort: 'port',
  messageId: 'message', messageIds: 'message',
};

/**
 * The most of a body the guard reads (above every legitimate one: a 10 MB attachment, base64 in JSON, is ~13.4 MB).
 * A larger body, while any job is private, is refused: what the rest of it names cannot be told.
 */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** The deepest a body's JSON may nest; deeper, while any job is private, is refused (it cannot be walked). */
export const MAX_DEPTH = 32;

/** Why the guard could not read a request (it refuses: what it cannot read, it cannot tell apart). */
class Unreadable extends Error {
  constructor(readonly status: 403 | 413, message: string) {
    super(message);
  }
}

/** A clone of the request's body, counting the bytes actually read (never the Content-Length header); null: none. */
async function readBody(req: Request): Promise<Buffer | null> {
  if (!req.body) return null;
  const reader = req.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      // Not awaited: cancelling one branch of a cloned (teed) body settles only once the other branch is read too.
      void reader.cancel().catch(() => undefined);
      throw new Unreadable(413, 'This request is too large to be checked for a teammate’s private job.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * The route Hono runs for this request, as the registry keys it: the FIRST matched handler (Hono composes the matches
 * in registration order and the first handler that answers ends it; middleware are the `ALL` entries). Two routes can
 * match one path (`/x/reorder` and `/x/:id`): the one deciding privacy must be the one that runs.
 */
export function handlerRoute(c: Pick<Context, 'req'>): { method: string; path: string } | null {
  for (const r of c.req.matchedRoutes) {
    if (r.method !== 'ALL') return { method: r.method, path: r.path };
  }
  return null;
}

/** The path parameters of `pattern` (Hono syntax: `:name`, `:name?`, `:name{re}`, `*`) in `path`. */
export function paramsOf(pattern: string, path: string): Record<string, string> {
  const names: string[] = [];
  const source = pattern
    .split('/')
    .map((seg) => {
      if (seg === '*') return '.*';
      const m = seg.match(/^:([A-Za-z0-9_]+)(\{[^}]+\})?(\?)?$/);
      if (!m) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(m[1]!);
      const body = m[2] ? m[2].slice(1, -1) : '[^/]+';
      return m[3] ? `?(?:(${body}))?` : `(${body})`;
    })
    .join('/');
  const match = new RegExp(`^${source}/?$`).exec(path);
  const out: Record<string, string> = {};
  if (!match) return out;
  names.forEach((n, i) => {
    const v = match[i + 1];
    if (v !== undefined) out[n] = decodeURIComponent(v);
  });
  return out;
}

/**
 * Request headers that name job content (`X-Agent-Id`: the OpenAI-compatible endpoint's agent; `X-RunHQ-Job-Id`: a
 * job's claim on the git credential route; a conversation by the voice provider's call id), lower-cased.
 */
export const HEADER_KINDS: Readonly<Record<string, IdKind>> = {
  'x-agent-id': 'content', 'x-job-id': 'content', 'x-runhq-job-id': 'content', 'x-channel-id': 'content', 'x-session-id': 'content',
  'x-conversation-id': 'conversation', 'x-vapi-call-id': 'conversation',
};

/**
 * The kind of id a key carries, whatever its spelling: `agentId`, `agent_id`, `agent-id`, `AgentId` are one key
 * (routes and integrations read every one of them).
 */
export function kindOfKey(key: string): IdKind | undefined {
  const direct = KEY_KINDS[key];
  if (direct) return direct;
  const camel = key.replace(/[-_]+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return KEY_KINDS[camel] ?? KEY_KINDS[camel.charAt(0).toLowerCase() + camel.slice(1)];
}

/**
 * What of a parsed JSON body is scanned for a private job's id as raw text: all of it but the door's words (`prose`,
 * top-level fields: http/privacyRegistry.ts). A body that is not an object is scanned whole.
 */
export function scannedText(parsed: unknown, prose: readonly string[]): string {
  if (prose.length === 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return JSON.stringify(parsed);
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (!prose.includes(k)) rest[k] = v;
  return JSON.stringify(rest);
}

/**
 * Every (kind, value) the request names: under a known key (path params, query, headers, the body at any depth), and
 * any private job's id in the body's text outside the door's words (`prose`).
 */
async function namedIds(c: Context, pattern: string | null, tokens: () => Array<{ jobId: string; token: string }>, prose: readonly string[]): Promise<Array<[IdKind, string]>> {
  const out: Array<[IdKind, string]> = [];
  const add = (key: string, value: unknown) => {
    const kind = kindOfKey(key);
    if (!kind) return;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (typeof v === 'string' && v) out.push([kind, v]);
      else if (typeof v === 'number' && Number.isFinite(v)) out.push([kind, String(v)]);
    }
  };
  if (pattern) for (const [k, v] of Object.entries(paramsOf(pattern, c.req.path))) add(k, v);
  for (const [k, v] of Object.entries(c.req.queries())) add(k, v);
  c.req.raw.headers.forEach((value, name) => {
    const kind = HEADER_KINDS[name.toLowerCase()];
    if (kind && value) for (const v of value.split(',')) if (v.trim()) out.push([kind, v.trim()]);
  });
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return out;
  // Every body, whatever its Content-Type or Content-Length claim (a route may parse it as JSON all the same): a clone,
  // so the route still reads its own.
  const bytes = await readBody(c.req.raw);
  if (!bytes || bytes.length === 0) return out;
  const text = bytes.toString('utf8');
  let parsed: unknown;
  let isJson = false;
  try {
    parsed = JSON.parse(text);
    isJson = true;
  } catch {
    // Not JSON: a form body names its ids as fields.
  }
  // Any private job's unguessable id anywhere in it (multipart, an encoding no parser here reads, a string value under
  // no known key) — but in the words a person wrote, where naming a job is mentioning it. The words are known only of
  // JSON (as the route reads it): any other body, and any door that declares none, is scanned as it came.
  const scanned = isJson && prose.length > 0 ? scannedText(parsed, prose) : text;
  for (const { token } of tokens()) if (scanned.includes(token)) out.push(['content', token]);
  if (isJson) walkIds(parsed, add);
  else for (const [k, v] of new URLSearchParams(text)) add(k, v);
  return out;
}

/** Every value under a known key, at any depth up to MAX_DEPTH; deeper is refused, never skipped. */
export function walkIds(root: unknown, add: (key: string, value: unknown) => void): void {
  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object') return;
    if (depth > MAX_DEPTH) throw new Unreadable(403, 'This request nests too deep to be checked for a teammate’s private job.');
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      add(k, v);
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(root, 0);
}

/** The private jobs a named value may be. */
export function privateJobsOf(deps: PrivacyGuardDeps, kind: IdKind, value: string): string[] {
  const p = deps.privacy;
  switch (kind) {
    case 'content': {
      const job = p.privateJobOf(value);
      return job ? [job] : [];
    }
    case 'todo':
      return p.privateJobsOfTodo(value);
    case 'run': {
      const job = deps.jobOfRun?.(value) ?? null;
      return job && p.privateJobOf(job) ? [job] : [];
    }
    case 'conversation': {
      const job = deps.jobOfConversation?.(value) ?? null;
      return job && p.privateJobOf(job) ? [job] : [];
    }
    case 'branch':
      return p.privateJobsOnBranch(value);
    case 'message': {
      const job = p.privateJobOfMessage?.(value) ?? null;
      return job ? [job] : [];
    }
    case 'port': {
      const port = Number(value);
      if (!Number.isInteger(port) || !deps.jobsOfPort) return [];
      return [...deps.jobsOfPort(port)].filter((job) => p.privateJobOf(job));
    }
  }
}

/**
 * Whether `userId` may do `door` to `jobId`: read it ('read'), stop it ('stop'), or act on it (any attempt, reported
 * when refused). The one rule both guards (this one, and the WebSocket server's for frames) and the /jobs/:id guard
 * apply.
 */
export function mayDo(privacy: PrivacyGuardDeps['privacy'], userId: string | null, jobId: string, door: DoorAttempt): boolean {
  if (door === 'read') return privacy.canSee(userId, jobId);
  if (door === 'stop') return privacy.canStop(userId, jobId);
  return privacy.canAct(userId, jobId, door);
}

/** What a refusal of `door` says. */
export function refusalOf(door: DoorAttempt): string {
  return door === 'read' || door === 'stop' ? new JobPrivacyError('Only members of this workspace can see this job.').message : ONLY_ITS_MEMBER;
}

/** `doors`: every door's class (http/privacyRegistry.ts httpDoors — the shared ones and the edition's). */
export function createPrivacyGuard(deps: PrivacyGuardDeps, doors: HttpDoors = httpDoors()): MiddlewareHandler {
  return async (c, next) => {
    if (!deps.privacy.hasPrivateJobs()) return next();
    const route = handlerRoute(c);
    const key = route ? routeKey(route.method, route.path) : null;
    const privacyClass = key ? doors.classOf(key) : undefined;
    const owns = ownedKinds(privacyClass);
    if (owns === 'all') return next();
    const door: DoorAttempt = c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : key ? doors.attemptOf(key) : 'act';
    const userId = (c.get('userId' as never) as string | null | undefined) ?? null;
    let named: Array<[IdKind, string]>;
    try {
      named = await namedIds(c, route?.path ?? null, () => deps.privacy.privateContentTokens?.() ?? [], proseFields(privacyClass));
    } catch (e) {
      // What the guard cannot read, it cannot tell apart from a private job's: refused.
      if (e instanceof Unreadable) return c.json({ success: false, error: e.message, code: 'job_private' }, e.status);
      throw e;
    }
    for (const [kind, value] of named) {
      if (owns.includes(kind)) continue;
      for (const jobId of privateJobsOf(deps, kind, value)) {
        if (!mayDo(deps.privacy, userId, jobId, door)) return c.json({ success: false, error: refusalOf(door), code: 'job_private' }, 403);
      }
    }
    return next();
  };
}
