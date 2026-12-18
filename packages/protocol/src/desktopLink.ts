/**
 * The desktop link: what RunHQ desktop and a workspace
 * server say to each other so that a member's jobs can have RunHQ Browser, on that member's own computer, do a piece
 * of browser work for them — an ERRAND.
 *
 * Trust: the workspace is treated as hostile by the desktop, root on that machine included. So the workspace can only
 * send a request (`errand.request`) that the member reads, word for word, on the computer before anything runs. The
 * browsing itself happens on the computer, by an agent there; the workspace never drives the browser, never sees a
 * page, and gets back only:
 *   - coarse states (`errand.state`: words from a fixed list, no content), and
 *   - one result of the TYPE the request asked for (`ErrandWant`), which the desktop enforces: a downloaded file, a
 *     number, yes/no, or at most 500 characters of text. Failures are codes; their words are the desktop's own.
 * There is no message that allows, approves, steers, sends input, reads the screen, or carries page content. Both
 * sides parse every message with these schemas.
 */
import { z } from 'zod';

/** Wire version; both sides refuse another. 2: errands (v1's step-by-step tool calls are gone). */
export const DESKTOP_LINK_VERSION = 2;
/** The WebSocket path on a workspace server. */
export const DESKTOP_LINK_PATH = '/api/desktop-link';
/** Largest message either side accepts (a request's files, base64, plus framing). */
export const DESKTOP_LINK_MAX_MESSAGE_BYTES = 36 * 1024 * 1024;
/** Largest file that crosses the link, and the most a request's files may come to together. */
export const DESKTOP_LINK_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The longest request text (what the member reads before they choose Run). */
export const ERRAND_BRIEF_MAX_CHARS = 4000;
/** The longest text an errand may send back (a `text` result); a request may ask for less. */
export const ERRAND_TEXT_RESULT_MAX_CHARS = 500;
/** At most this many files may come with a request (each only for uploading; the agent never reads them). */
export const ERRAND_MAX_FILES = 10;
/** At most this many sites a request may name. */
export const ERRAND_MAX_SITES = 20;

const Id = z.string().min(1).max(128);
const Text = (max: number) => z.string().max(max);

/** The string a desktop signs with its device key to answer the server's nonce. */
export function desktopLinkChallenge(nonce: string, workspaceHost: string): string {
  return `runhq-desktop-link:v${DESKTOP_LINK_VERSION}:${workspaceHost}:${nonce}`;
}

// ---------------------------------------------------------------------------
// What an errand brings back: its TYPE is fixed by the request and enforced by the desktop.
// ---------------------------------------------------------------------------

/** What the job wants back, in words for the member and the agent (shown on the request card). */
const WantDescription = Text(300).min(1);

export const ErrandWant = z.discriminatedUnion('kind', [
  /** One file the errand downloaded in RunHQ Browser (never one the agent wrote). */
  z.object({ kind: z.literal('file'), description: WantDescription }).strict(),
  /** One finite number. */
  z.object({ kind: z.literal('number'), description: WantDescription }).strict(),
  /** Yes or no. */
  z.object({ kind: z.literal('yesno'), description: WantDescription }).strict(),
  /** Short text, at most `maxChars` (≤ ERRAND_TEXT_RESULT_MAX_CHARS). */
  z.object({
    kind: z.literal('text'),
    description: WantDescription,
    maxChars: z.number().int().min(1).max(ERRAND_TEXT_RESULT_MAX_CHARS),
  }).strict(),
  /** Nothing comes back but done / not done (the errand is an action: "pay this invoice"). */
  z.object({ kind: z.literal('done'), description: WantDescription }).strict(),
]);
export type ErrandWant = z.infer<typeof ErrandWant>;

const FileData = z.object({
  name: Text(255).min(1),
  mime: Text(255),
  /** base64 of the bytes. */
  data: z.string().max(Math.ceil(DESKTOP_LINK_MAX_FILE_BYTES / 3) * 4),
}).strict();
export type ErrandFile = z.infer<typeof FileData>;

export const ErrandResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), file: FileData }).strict(),
  z.object({ kind: z.literal('number'), value: z.number().finite() }).strict(),
  z.object({ kind: z.literal('yesno'), value: z.boolean() }).strict(),
  z.object({ kind: z.literal('text'), text: Text(ERRAND_TEXT_RESULT_MAX_CHARS) }).strict(),
  z.object({ kind: z.literal('done') }).strict(),
]);
export type ErrandResult = z.infer<typeof ErrandResult>;

/** Whether a result is of the type the request asked for (both sides check; the desktop's check is the one that matters). */
export function resultMatchesWant(want: ErrandWant, result: ErrandResult): boolean {
  if (want.kind !== result.kind) return false;
  if (want.kind === 'text' && result.kind === 'text') return result.text.length <= want.maxChars;
  return true;
}

/**
 * Why an errand brought nothing back. Codes only: the words are the desktop's own (errandFailureWords), never text
 * the agent or a page wrote, so a failure cannot carry page content either.
 */
export const ErrandFailure = z.enum([
  /** The member chose Stop, or closed the errand's window. */
  'stopped',
  /** The member chose Don't send at the result review. */
  'result_withheld',
  /** The agent could not do it (the site did not have it, a step was refused, …). */
  'not_possible',
  /** The member said no to an action the errand needed. */
  'action_denied',
  /** Past the errand's step or time limit. */
  'limit_reached',
  /** The model the agent runs on was unavailable (no credit, offline, …). */
  'model_unavailable',
  /** Anything else on the computer. */
  'failed',
]);
export type ErrandFailure = z.infer<typeof ErrandFailure>;

/** The words for each failure, the same on both sides. */
export const ERRAND_FAILURE_WORDS: Record<ErrandFailure, string> = {
  stopped: 'The person stopped the errand on their computer.',
  result_withheld: 'The person chose not to send the result.',
  not_possible: 'The errand could not be done (the browser agent found no way to do what the request asked).',
  action_denied: 'The person said no to a step the errand needed.',
  limit_reached: 'The errand ran past its step or time limit.',
  model_unavailable: 'The browser agent’s model was unavailable on the person’s computer.',
  failed: 'The errand failed on the person’s computer.',
};

/** Where a running errand stands, as the workspace may know it (no content). */
export const ErrandState = z.enum(['working', 'needs_member', 'reviewing']);
export type ErrandState = z.infer<typeof ErrandState>;

// ---------------------------------------------------------------------------
// Workspace → desktop
// ---------------------------------------------------------------------------

export const ErrandRequest = z.object({
  type: z.literal('errand.request'),
  requestId: Id,
  jobId: Id,
  jobName: Text(500),
  taskTitle: Text(1000).nullable(),
  /** What the errand is to do, in the job's words: shown to the member verbatim, and the agent's only instructions. */
  brief: Text(ERRAND_BRIEF_MAX_CHARS).min(1),
  /** Registrable domains (eTLD+1) it may use; empty: any public site. The member may narrow it. */
  sites: z.array(Text(253).min(1)).max(ERRAND_MAX_SITES),
  want: ErrandWant,
  /** Files only for uploading to a site; the agent sees their names and sizes, never their contents. */
  files: z.array(FileData).max(ERRAND_MAX_FILES),
});
export type ErrandRequest = z.infer<typeof ErrandRequest>;

export const ServerToDesktop = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), version: z.literal(DESKTOP_LINK_VERSION), nonce: z.string().min(32).max(128) }),
  z.object({ type: z.literal('ready'), memberId: Id, workspaceId: Id }),
  ErrandRequest,
  /** This desktop's Run was the first for the request: it may start the errand (first accept wins). */
  z.object({ type: z.literal('errand.confirm'), requestId: Id }),
  /** Another desktop's Run won, or the job stopped asking: drop the request. */
  z.object({ type: z.literal('errand.resolved'), requestId: Id, outcome: z.enum(['taken', 'withdrawn']) }),
  /** The job no longer wants it: stop (the safe direction). */
  z.object({ type: z.literal('errand.cancel'), errandId: Id }),
  z.object({ type: z.literal('job.ended'), jobId: Id }),
]);
export type ServerToDesktop = z.infer<typeof ServerToDesktop>;

// ---------------------------------------------------------------------------
// Desktop → workspace
// ---------------------------------------------------------------------------

export const DesktopToServer = z.union([
  z.object({ type: z.literal('auth'), version: z.literal(DESKTOP_LINK_VERSION), deviceId: Id, signature: z.string().max(200) }),
  /** The member chose Run here; nothing starts until the workspace confirms this desktop won. */
  z.object({ type: z.literal('errand.accept'), requestId: Id }),
  z.object({
    type: z.literal('errand.decline'),
    requestId: Id,
    /**
     * denied: the member said no. expired: nobody answered. busy: too many at once. rate_limited: this job asked too
     * often. failed: the member chose Run here (confirmed) but the errand could not start on this computer.
     */
    reason: z.enum(['denied', 'expired', 'busy', 'rate_limited', 'failed']),
  }),
  z.object({ type: z.literal('errand.started'), requestId: Id, errandId: Id, jobId: Id }),
  z.object({ type: z.literal('errand.state'), errandId: Id, state: ErrandState }),
  z.object({ type: z.literal('errand.result'), errandId: Id, ok: z.literal(true), result: ErrandResult }),
  z.object({ type: z.literal('errand.result'), errandId: Id, ok: z.literal(false), code: ErrandFailure }),
]);
export type DesktopToServer = z.infer<typeof DesktopToServer>;

/** A member's computer enrolled for a workspace, as the member sees it (Account settings). */
export interface DesktopBrowserDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  online: boolean;
}
