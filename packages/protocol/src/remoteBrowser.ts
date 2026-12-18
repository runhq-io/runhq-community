/**
 * Remote browser: a member's own browser on their own computer, which their jobs use through
 * a remote-browser provider's extension and relay ("the provider"). What the server and the client say about it.
 */

/** The computer, as it says of itself (the hostname and local addresses come from the provider's helper, when installed). */
export interface RemoteBrowserComputer {
  /** "Chrome on Windows", "Edge on Mac". */
  name: string;
  browser: string;
  os: string;
  /** The provider's extension version. */
  version: string;
  hostname?: string;
  addresses?: string[];
}

/**
 * connecting: reaching the computer's provider extension. offline: its browser is closed or the computer sleeps. ready: jobs can use
 * it. unpaired: it disconnected this workspace (connect it again).
 */
export type RemoteBrowserStatus = 'connecting' | 'offline' | 'ready' | 'unpaired';

/** A member's browser, as only they see it. */
export interface RemoteBrowser {
  id: string;
  name: string;
  status: RemoteBrowserStatus;
  computer: RemoteBrowserComputer | null;
  /** The address the provider's relay saw it connect from (not reported by the computer itself). */
  publicIp: string | null;
  /** The one their jobs use when several are connected. */
  preferred: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  /** Jobs working in it now. */
  jobs: number;
  /**
   * When its provider holds a job's actions for the member's OK (their choice in the provider's connected-apps settings): never,
   * asked on the computer only, or on the computer or here. null: not known yet (it has not been online). Jobs use it
   * only at 'computer' ("Ask me here first"): approvals are answered on the member's own computer, never through RunHQ
   * (REQUIRED_APPROVALS).
   */
  approvals: RemoteBrowserApprovals | null;
}

export type RemoteBrowserApprovals = 'off' | 'computer' | 'anywhere';

/** The only approvals level at which RunHQ drives a member's browser: "Ask me here first", on their computer. */
export const REQUIRED_APPROVALS: RemoteBrowserApprovals = 'computer';

/**
 * An action of a job waiting for its member's OK, held by the provider on the computer: what it does (`Click "Pay $40"`), on
 * which site, why it waits ("pays or buys"), the text it would send, until when. Answered on the member's computer
 * only: RunHQ never answers an approval.
 */
export interface JobBrowserApproval {
  id: string;
  action: string;
  site: string;
  why: string;
  text?: string;
  expiresAt: string;
}

/**
 * POST /api/remote-browsers/preview: whose a provider's pairing link is, read from the provider before anything is
 * paired, for the member to confirm. `computer`: the name the computer's extension gives itself; `accountServer`: the
 * provider's account server it is on; `fingerprint`: the computer's key, as the link names it (checked against what the
 * provider answered), which the member confirms by sending it back with the pairing (POST /api/remote-browsers
 * `confirm`). The provider does not tell an app which of its accounts a computer is signed in to.
 */
export interface RemoteBrowserPairingPreview {
  computer: string;
  accountServer: string;
  fingerprint: string;
  expiresAt: string;
}

/** GET /api/remote-browsers. connect: where the one-click connect goes (the provider's /connect page, under `apiBase`) and how the provider names us. */
export interface RemoteBrowserList {
  browsers: RemoteBrowser[];
  connect: { apiBase: string; appName: string };
}

/** GET /api/jobs/:id/browser: the job's browser, as the member it is for sees it. */
export interface JobBrowser {
  browser: RemoteBrowser | null;
  /** Why the job cannot use a browser (null: it can). */
  unavailable: string | null;
  /** Its window on the computer, once it opened one; asking: what it needs the member to do there. */
  drive: { url: string; asking: string | null; approval: JobBrowserApproval | null } | null;
  /** How many steps it took in the browser (its Browser tab stays to read them after the window closed). */
  steps: number;
  /**
   * RunHQ Browser, in its member's RunHQ desktop, when the job's `runhq browser` goes there (not to the provider): ready (a
   * computer is online, no errand asked), waiting (an errand waits for the member's Run on their computer) or running
   * (the errand runs there; `errand` says where it stands). `computer` is shown to the member only. Absent from servers
   * before RunHQ Browser.
   */
  desktop?: JobDesktopBrowser | null;
  /**
   * The team browser, when the job's `runhq browser` goes there: its tabs, and the action it
   * holds for a team member's OK (which anyone who may act on the job answers in RunHQ), or what it asked a person to
   * do in the live view. Absent from servers before the team browser.
   */
  team?: JobTeamBrowser | null;
  /**
   * The job asks the team to turn the team browser on (`runhq browser turn-on`): why, and
   * since when. Its chat shows it with the way to Server settings › Browser and "Not now" until someone answers
   * (the switch goes on, or not now). Absent from servers before it.
   */
  teamTurnOn?: JobTeamBrowserTurnOn | null;
}

/** A job's request to turn the team browser on. */
export interface JobTeamBrowserTurnOn {
  reason: string;
  /** Epoch ms. */
  askedAt: number;
}

export interface JobTeamBrowser {
  tabs: Array<{ id: number; title: string; url: string }>;
  approval: TeamBrowserApproval | null;
  /** What the job asked a person to do at the page (a sign-in, a code), until someone presses Done. */
  asking: string | null;
}

/** An action of a job held in the team browser for a team member's OK. */
export interface TeamBrowserApproval {
  id: string;
  /** "Click “Pay now”", "Upload 2 files (a.pdf, b.pdf)" … */
  action: string;
  /** Why it is asked ("it looks like it pays or buys"). */
  why: string[];
  /** The site it happens on (host). */
  site: string;
  /** Text it would send, when it typed some. */
  text: string | null;
  /** PNG of the target and around it, secret fields painted over (base64). */
  screenshot: string | null;
  askedAt: number;
}

/** GET /api/team-browser: the workspace's team browser, for Server settings › Browser. */
export interface TeamBrowserState {
  enabled: boolean;
  /** Chrome is in this workspace's image. */
  installed: boolean;
  running: boolean;
  /** Why it could not start, the last time it tried. */
  problem: string | null;
  /** Bytes of memory it takes (all of Chrome's processes and its screen), while it runs; null when unreadable (or a
   * server before the browser's controls). */
  memoryBytes?: number | null;
  /** Every page open in it, as Chrome lists them. */
  tabs: TeamBrowserTab[];
}

/** A page open in the team browser. */
export interface TeamBrowserTab {
  /** Chrome's id for it, what closing it names (a number on servers before the browser's controls). */
  id: string | number;
  title: string;
  url: string;
  /** job: a job opened it; signin: the members' sign-in tab; popup: a page opened it; other: none of these. */
  kind?: 'job' | 'signin' | 'popup' | 'other';
  /** The job it belongs to: the job that opened it, or whose page opened it. */
  jobId: string | null;
}

/** The live view's input: a member's mouse and keyboard on the page they watch (coordinates in page pixels). */
export type TeamBrowserInput =
  | { kind: 'mouse'; type: 'mousePressed' | 'mouseReleased' | 'mouseMoved'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: 'key'; type: 'keyDown' | 'keyUp'; key: string; code: string; keyCode: number; modifiers?: number }
  | { kind: 'text'; text: string };

export interface JobDesktopBrowser {
  state: 'ready' | 'waiting' | 'running';
  computer: string | null;
  /** While running: working, needs_member (an OK or a hand-off on the computer) or reviewing (the result, before it is sent). */
  errand: 'working' | 'needs_member' | 'reviewing' | null;
}

/**
 * One step of what a job did in its member's browser (the job's "Browser" tab, server/src/remoteBrowser/
 * JobBrowserSteps.ts). call: a browser tool call in plain words (never what it typed). ask: the job asked its member
 * for something (open while `running`, closed by their Done). approval: an action waited for the member's OK (open
 * while `running`; done when allowed, error when not). note: the window opened or closed.
 */
export interface JobBrowserStep {
  id: number;
  jobId: string;
  at: number;
  kind: 'call' | 'ask' | 'approval' | 'note';
  tool: string | null;
  summary: string;
  /** The page it ended on: host and path only. */
  url: string | null;
  /** Why it failed; for an ask, how it ended ("Done on the computer"). */
  error: string | null;
  status: 'running' | 'done' | 'error';
  /** A screenshot it took (JPEG, base64), the latest ones only. */
  image: string | null;
}

/**
 * What a job's screen sends its member (the provider's remote screen: one JPEG frame in flight). View only: nothing the member
 * does in RunHQ reaches the page (they act on the page on their computer).
 */
export type RemoteBrowserScreenMessage =
  | { type: 'screen.started'; url: string; title: string }
  | { type: 'screen.frame'; frameId: number; jpeg: string; width: number; height: number; url: string }
  /** The team browser's watched page: its address, title and loading, as Chrome reports a change. */
  | {
      type: 'screen.page'; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean;
      /** The page's open alert, confirm or prompt: the page waits on it, and so does input to the page. */
      dialog: { type: string; message: string; defaultPrompt: string } | null;
    }
  /** The team browser: text this member's own action put on its clipboard (a Copy button, ⌘/Ctrl+C), for theirs. */
  | { type: 'screen.clipboard'; text: string }
  | { type: 'screen.stopped'; reason: string };

export type TeamBrowserNavAction = 'back' | 'forward' | 'reload' | 'stop';

/** What the team browser's live view watches: its sign-in tab, or a job's tab. */
export type TeamBrowserScreenTarget = { kind: 'signin' } | { kind: 'job'; jobId: string };

export type RemoteBrowserClientMessage =
  /**
   * width/height: the pane in device pixels; density: its screen's devicePixelRatio. With density the watched page is
   * laid out at the pane's size and streamed 1:1 (server teamBrowser/viewport.ts); without (older clients), it keeps
   * the window's size, shrunk to fit.
   */
  | { type: 'team-browser:screen:start'; target: TeamBrowserScreenTarget; width: number; height: number; density?: number }
  /** The pane changed size: the watched page is laid out again at it. */
  | { type: 'team-browser:screen:resize'; width: number; height: number; density: number }
  | { type: 'team-browser:screen:stop' }
  | { type: 'team-browser:screen:ack'; frameId: number }
  | { type: 'team-browser:input'; input: TeamBrowserInput }
  | { type: 'team-browser:goto'; url: string }
  /** The live view's back, forward, reload and stop, on the watched tab. */
  | { type: 'team-browser:nav'; action: TeamBrowserNavAction }
  /** The live view's answer to the page's alert, confirm or prompt. */
  | { type: 'team-browser:dialog'; accept: boolean; text?: string }
  | { type: 'remote-browser:screen:start'; jobId: string; width: number; height: number }
  | { type: 'remote-browser:screen:stop'; jobId: string }
  /** The frame was shown: send the next one. */
  | { type: 'remote-browser:screen:ack'; jobId: string; frameId: number };

export type RemoteBrowserServerMessage =
  /** The member's browsers (browsers) or a job's browser (jobId) changed: read again. Sent to that member only. */
  | { type: 'remote-browser:changed'; jobId?: string; browsers?: true }
  /** A job needs the member at their computer (a sign-in, a code). Sent to that member only. */
  | { type: 'remote-browser:needs-you'; jobId: string; projectId: string; jobName: string | null; reason: string }
  | { type: 'remote-browser:screen'; jobId: string; message: RemoteBrowserScreenMessage }
  /** The team browser's live view: frames of the tab this client watches. */
  | { type: 'team-browser:screen'; message: RemoteBrowserScreenMessage }
  /** A step of the job's browser work began or changed (to everyone who may read the job: the team). */
  | { type: 'remote-browser:step'; jobId: string; step: JobBrowserStep };
