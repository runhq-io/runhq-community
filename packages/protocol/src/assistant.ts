/**
 * The chat agent — wire contract.
 *
 * A chat (the dock's agent chats, and `/agent …` in any room — see
 * assistantCommand.ts) is answered by one of the server's OWN agents
 * (`AgentEntity`), chosen per chat. There is no built-in: being summoned
 * through the chat is what grants an agent the operator layer below — the
 * product map, every module's readiness, reads and actions — so any agent
 * picked here has the same reach; the agent contributes who it is (its name,
 * character, own instructions, model, and whether it runs on a coder CLI or
 * the API), never a different set of capabilities.
 *
 * Execution model, in one line: **reads on the server, actions in the
 * requester's browser.** Read tools run on the workspace server, filtered by
 * the caller's permissions. Action tools are delegated to the requesting
 * client over the socket (`assistant:tool_call` → `assistant:tool_result`),
 * where they run through the very API calls the UI makes — so every route
 * permission applies unchanged and navigation is native. The action tools are
 * therefore declared HERE, once, so the server can advertise them to the
 * model and the client can refuse anything it was not told about.
 */

import type { AgentCharacter, DeploySuccessAction, TodoStatusBase } from './index.js';
// The tool catalog, by VALUE: the navigate schema names the project's tools
// from it rather than restating them, so a tool added, renamed or parked in
// `./tools/definitions/` can never leave a stale list in the model's prompt.
// Not a cycle: `tools/types.ts` reaches back here only for `AssistantAnchorId`,
// a type-only import that erases at runtime.
import { OFFERED_TOOL_IDS, TOOL_IDS, TOOLS, toolPlaceIds, toolPlaceLabel, type ToolId } from './tools/index.js';
import { PROJECT_SETTINGS_SECTIONS, projectSettingsTabs } from './projectSettings.js';
import { ACCOUNT_SETTINGS_SECTIONS } from './accountSettings.js';
import { ACTION_TOOL, READ_TOOL, type AssistantToolAnnotations } from './assistantAnnotations.js';
import { EDITION_ASSISTANT_CLIENT_TOOLS } from './edition.js';

/**
 * What the user is looking at when they send a message — the page beside the
 * chat sidebar, snapshotted per MESSAGE (not per chat: the page changes while
 * a conversation goes on, and "this job" must mean the job that was open when
 * the user typed it).
 *
 * It is carried on the wire and used only to build the turn's prompt: it is
 * never persisted onto the message or shown to other room members, because it
 * describes the SENDER's screen, not the room's.
 *
 * `view` is the surface in the agent's own navigation vocabulary, so the ids
 * in it are directly usable — `tab` is a `navigate` tab id, `projectId` is a
 * real project id. `label` is the very line the sender sees in the chat
 * sidebar ("Viewing: acme-web › Jobs › fix login"), so what the agent is told
 * and what the user was shown can never drift apart.
 */
export interface AssistantContext {
  /** The page the sender was on; null when it is not a surface we can name. */
  view?: AssistantSurface | null;
  /** The human line the sender saw in the sidebar for `view`. */
  label?: string | null;
  /** Names for the ids in `view`, so the agent can speak in the user's words. */
  projectName?: string | null;
  jobName?: string | null;
  /** The browser pathname — the fallback for "this page" when `view` is null. */
  pathname?: string;
}

/** One tool the assistant ran during a turn, recorded on the reply. */
export interface AssistantAction {
  tool: string;
  /** Human one-liner: "Created task \"Fix login\"", "Opened Server settings › Team". */
  summary: string;
  ok: boolean;
  error?: string;
  /**
   * This was a READ, not a change — the tool's own `readOnlyHint`.
   *
   * Reads are how the agent worked, not what it did to your project, and the
   * turn trace already shows that work in full. Surfacing "Listed 26 jobs"
   * beside "Sent a message to the job" buries the one thing that actually
   * happened in a log of homework, so the reply's action chips skip these.
   * Absent on actions recorded before this field existed — treat only an
   * explicit `true` as a read.
   */
  readOnly?: boolean;
  /**
   * The thing this action acted ON, as a surface — so "Created task \"Fix
   * login\"" is a way to GO to that task, not just a note that it happened.
   *
   * It is the same vocabulary `navigate` takes, which is the point: the
   * action log's chip and the agent's own navigation lead to one place, and
   * the client validates a surface here exactly as it validates one there.
   * Absent when the tool changed nothing addressable (a deploy, a setting) —
   * and on every action recorded before this field existed, which is why the
   * chip must render perfectly well without it.
   */
  target?: AssistantSurface;
}

/** A message in a user's private assistant conversation (the dock's default view). */
export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Present on assistant replies that ran tools. */
  actions?: AssistantAction[];
  createdAt: string;
}

/** The metadata an assistant reply posted INTO A CHAT ROOM carries. */
export interface AssistantChatMetadata {
  turnId: string;
  actions: AssistantAction[];
  /** The `AgentEntity` that answered — the message's author, for the avatar and name. */
  agentId: string;
}

// ----------------------------------------------------------------------------
// Navigation targets — what `navigate` can point the requester's browser at.
// Section/tab ids are validated by the client against its own registries.
// ----------------------------------------------------------------------------

/**
 * Elements the assistant may scroll to and highlight after navigating. The
 * client marks them with `data-assistant-anchor="<id>"`; the list lives here
 * so the navigate schema can reject an anchor no page renders (the model
 * would otherwise "focus" something invisible and report success).
 */
export const ASSISTANT_ANCHORS = [
  'stripe-key',
  'widget-enable',
  'widget-snippet',
  'sdk-snippet',
  'sdk-identify',
  'deploy-environments',
  'github-link',
  'secrets-new',
  'marketing-channels',
  'marketing-content',
  'marketing-destinations',
] as const;
export type AssistantAnchorId = (typeof ASSISTANT_ANCHORS)[number];

export function isAssistantAnchor(v: unknown): v is AssistantAnchorId {
  return typeof v === 'string' && (ASSISTANT_ANCHORS as readonly string[]).includes(v);
}

/**
 * A SURFACE of the app, named by ids alone — one page the user can be on.
 *
 * It is deliberately one vocabulary for both directions: `navigate` names a
 * surface to OPEN, and `AssistantContext.view` names the surface the user is
 * ALREADY on. The agent therefore reads where the user is in exactly the
 * words it uses to send them somewhere, and neither side needs a second
 * registry of page names.
 */
export type AssistantSurface =
  /** `section`: a place inside the tool's own strip (tools/places.ts: a section, or one of its views). */
  | { kind: 'project_tab'; projectId: string; tab: string; section?: string }
  | { kind: 'job'; projectId: string; jobId: string }
  | { kind: 'task'; projectId: string; taskId: string }
  /** `tab`: with a tabbed section, one of its tabs (`projectSettingsTabs`). */
  | { kind: 'project_settings'; projectId: string; section?: string; tab?: string }
  | { kind: 'server_settings'; section?: string }
  | { kind: 'home'; section?: string }
  | { kind: 'dashboard' }
  /** The server-wide Reports: every project's task activity, opened from the Dashboard's Reports card. */
  | { kind: 'server_reports' }
  | { kind: 'chat_room'; channelId: string }
  /**
   * The project's TOOL LIBRARY — every tool the product has, which of them
   * this user has enabled here, and the rest waiting to be added. `tool`
   * optionally scrolls to one tool's card, which is how "there is a tool for
   * that, here it is" lands on the thing itself rather than on a list.
   *
   * A surface like any other, in both directions: the agent can send someone
   * here, and can read that they are already here and shopping for a tool.
   */
  | { kind: 'tool_library'; projectId: string; tool?: string };

export type AssistantNavigateTarget = AssistantSurface & {
  /** Scroll to and highlight this element once the page is open. */
  focus?: AssistantAnchorId;
};

// ----------------------------------------------------------------------------
// Narrowing untrusted input — a context arrives from a browser and goes
// straight into a system prompt, so it is rebuilt field by field here rather
// than cast. This lives in the protocol, beside the types, so the client that
// sends one and the server that reads one agree on exactly one definition.
// ----------------------------------------------------------------------------

/** Longest accepted value for any single context field. */
const CONTEXT_FIELD_MAX = 512;

function contextString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= CONTEXT_FIELD_MAX ? value : null;
}

/** Narrow an untrusted value to an `AssistantSurface`; null when it names none. */
export function parseAssistantSurface(raw: unknown): AssistantSurface | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = contextString(r.kind);
  const projectId = contextString(r.projectId);
  const section = contextString(r.section);
  switch (kind) {
    case 'project_tab': {
      const tab = contextString(r.tab);
      return projectId && tab ? { kind, projectId, tab, ...(section ? { section } : {}) } : null;
    }
    case 'job': {
      const jobId = contextString(r.jobId);
      return projectId && jobId ? { kind, projectId, jobId } : null;
    }
    case 'task': {
      const taskId = contextString(r.taskId);
      return projectId && taskId ? { kind, projectId, taskId } : null;
    }
    case 'project_settings': {
      const tab = contextString(r.tab);
      return projectId ? { kind, projectId, ...(section ? { section } : {}), ...(tab ? { tab } : {}) } : null;
    }
    case 'server_settings':
    case 'home':
      return { kind, ...(section ? { section } : {}) };
    case 'dashboard':
    case 'server_reports':
      return { kind };
    case 'chat_room': {
      const channelId = contextString(r.channelId);
      return channelId ? { kind, channelId } : null;
    }
    case 'tool_library': {
      // `tool` is optional: the library itself is a surface, and a card on it
      // is the same surface scrolled. An unknown id is simply not carried —
      // the client validates it against the catalog before it focuses one.
      const tool = contextString(r.tool);
      return projectId ? { kind, projectId, ...(tool ? { tool } : {}) } : null;
    }
    default:
      return null;
  }
}

/** The project a surface belongs to, when it names one. */
export function assistantSurfaceProjectId(view: AssistantSurface | null | undefined): string | null {
  return view && 'projectId' in view ? view.projectId : null;
}

/** Narrow an untrusted value to an `AssistantContext`; null when it says nothing. */
export function parseAssistantContext(raw: unknown): AssistantContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const context: AssistantContext = {
    view: parseAssistantSurface(r.view),
    label: contextString(r.label),
    projectName: contextString(r.projectName),
    jobName: contextString(r.jobName),
  };
  const pathname = contextString(r.pathname);
  if (pathname) context.pathname = pathname;
  return context.view || context.label || context.pathname ? context : null;
}

// ----------------------------------------------------------------------------
// Modules — every RunHQ capability the assistant can set up and run describes
// its readiness in this shape, so `get_project_readiness` returns all of them
// in one read and the model can plan from real state instead of guessing.
// ----------------------------------------------------------------------------

export const ASSISTANT_MODULE_IDS = ['tools', 'tasks', 'jobs', 'git', 'deploy', 'widget', 'users', 'sales', 'marketing', 'revenue', 'automations'] as const;
export type AssistantModuleId = (typeof ASSISTANT_MODULE_IDS)[number];

/**
 * `ready`: usable now. `partial`: works, but a step is still missing.
 * `not_configured`: nothing set up yet. `unavailable`: cannot be set up from
 * here (a dependency such as the cloud API or GitHub is missing).
 */
export type ModuleReadinessState = 'ready' | 'partial' | 'not_configured' | 'unavailable';

/** One concrete step the user (or the assistant, via `tool`) can take to move a module forward. */
export interface MissingStep {
  what: string;
  /** Where in the product the step is done — hand it straight to `navigate`. */
  where: AssistantNavigateTarget;
  how: string;
  /** A page outside RunHQ the step needs (a Stripe dashboard, a DNS console). */
  externalUrl?: string;
  /** Who may do it; a server permission name or a role. */
  requires?: 'owner' | 'administrator' | string;
  /** The assistant tool that performs the step, when one exists. */
  tool?: string;
}

export interface ModuleReadiness {
  state: ModuleReadinessState;
  summary: string;
  missing: MissingStep[];
  /** Small, model-readable facts that shaped the verdict (counts, names, flags). */
  facts?: Record<string, string | number | boolean | null>;
}

// ----------------------------------------------------------------------------
// Agent options — what an agent chat can run on.
// ----------------------------------------------------------------------------

export interface AssistantAgentOption {
  /** The `AgentEntity` id. */
  id: string;
  name: string;
  character: AgentCharacter | null;
  /** `api`: the metered Anthropic loop; `claude` / `codex`: a headless CLI run on the workspace. */
  engine: 'api' | 'claude' | 'codex';
  model: string | null;
  /** A coder agent whose CLI is not logged in still answers — through the API — with a note. */
  available: boolean;
  unavailableReason?: 'not_logged_in';
  /** What a chat with no choice (`assistantAgentId` null) runs on: the server's first agent. */
  isDefault: boolean;
}

// ----------------------------------------------------------------------------
// Client tools
// ----------------------------------------------------------------------------

export { ACTION_TOOL, READ_TOOL, type AssistantToolAnnotations } from './assistantAnnotations.js';

/** Anthropic tool shape, kept minimal so this package stays SDK-free. */
export interface AssistantToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  /** Status line while it runs: "Reading tasks", "Creating a channel". */
  label: string;
  annotations: AssistantToolAnnotations;
}

/**
 * The tools `navigate` will accept, spelled for the model: `commits (Git)`.
 *
 * Generated from the catalog rather than written out, because a hand-kept
 * list is a list that drifts — and a model that has been told about a tool
 * this build does not have will confidently open nothing. Parked tools are
 * left out for the same reason the library leaves them out: they are not
 * something the product offers yet.
 */
const NAVIGABLE_TOOLS = OFFERED_TOOL_IDS.map((id) => `${id} (${TOOLS[id].label})`).join(' | ');

/** A place in a tool as the model is offered it: its id, and the label a person calls it when that differs. */
const placeChoice = (tool: ToolId, id: string): string => {
  const label = toolPlaceLabel(tool, id);
  return label.toLowerCase() === id ? id : `${id} (${label})`;
};

/** Each tool with places of its own, and those places: `project_tab users (Sales & Support): overview | …`. */
const TOOL_PLACE_CHOICES = TOOL_IDS
  .filter((id) => toolPlaceIds(id).length > 0)
  .map((id) => `project_tab ${id} (${TOOLS[id].label}): ${toolPlaceIds(id).map((place) => placeChoice(id, place)).join(' | ')}. `)
  .join('');

/** Each tabbed settings section and its tabs: `project_settings section deploy: environments | …`. */
const SETTINGS_TAB_CHOICES = PROJECT_SETTINGS_SECTIONS
  .filter((section) => projectSettingsTabs(section).length > 0)
  .map((section, i) => `${i === 0 ? 'project_settings section' : 'section'} ${section}: ${projectSettingsTabs(section).join(' | ')}`)
  .join('; ');

const NAVIGATE_TARGET_SCHEMA = {
  type: 'object',
  description: 'Where to go. `kind` picks the surface; the other fields identify it.',
  properties: {
    kind: {
      type: 'string',
      enum: ['project_tab', 'job', 'task', 'project_settings', 'server_settings', 'home', 'dashboard', 'server_reports', 'chat_room', 'tool_library'],
    },
    projectId: { type: 'string' },
    tab: {
      type: 'string',
      description: `project_tab: ${NAVIGABLE_TOOLS}. ${SETTINGS_TAB_CHOICES}`,
    },
    tool: {
      type: 'string',
      description:
        'tool_library: optionally the one tool whose card to scroll to, by the same id `tab` takes. Omit to open the library itself.',
    },
    jobId: { type: 'string' },
    taskId: { type: 'string' },
    section: {
      type: 'string',
      description:
        TOOL_PLACE_CHOICES +
        `project_settings: ${PROJECT_SETTINGS_SECTIONS.join(' | ')}. ` +
        'server_settings: general | projects | machine | agent-defaults | jobs | agents | tools | prompts | secrets | team | roles | security | ports | logs. ' +
        `home: ${['dashboard', 'pulls', 'marketing', ...ACCOUNT_SETTINGS_SECTIONS.map((a) => `settings/${a}`)].join(' | ')}`,
    },
    channelId: { type: 'string' },
    focus: {
      type: 'string',
      enum: [...ASSISTANT_ANCHORS],
      description: 'Optional: an element on the opened page to scroll to and highlight.',
    },
  },
  required: ['kind'],
} as const;

/**
 * The coding CLIs a fresh `create_job` coder can run — the interactive coder
 * starter templates. Never the `general` seed: that one is a lone trigger the
 * workflow DESIGN loop is expected to build out conversationally, and a job the
 * assistant has just called "started" must actually start coding.
 */
export const ASSISTANT_JOB_CODERS = ['claude-code', 'codex'] as const;
export type AssistantJobCoder = (typeof ASSISTANT_JOB_CODERS)[number];
export const DEFAULT_ASSISTANT_JOB_CODER: AssistantJobCoder = 'claude-code';

/**
 * The title of the task a `create_job` files for a `prompt`. Every job the
 * assistant starts runs on a task and its own isolated branch — a job on a
 * bare prompt would work in the project's shared checkout, on whatever branch
 * it has out, beside the person and every other job. So a prompt is filed as
 * a task first (its description), under the model's `title` when it gave
 * one, else the prompt's first line.
 */
export function assistantJobTaskTitle(prompt: string, title?: string | null): string {
  const given = title?.trim();
  if (given) return given.slice(0, 200);
  const firstLine = prompt.trim().split('\n')[0]?.trim() ?? '';
  return (firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine) || 'Untitled';
}

/**
 * Closed lists the action schemas expose as enums, so the model picks from
 * what the server accepts instead of learning the vocabulary from a 400.
 *
 * The task statuses and deploy actions are typed in `index.ts`, which
 * re-exports this module: importing their VALUES from there would read a
 * `const` of a module whose body has not run yet (a cycle), so the lists are
 * spelled here and pinned to the types with `satisfies` — a status added to
 * `TodoStatusBase` (or an action added to `DeploySuccessAction`) fails this
 * file's typecheck until it is added here too.
 */
const TASK_STATUS_KEYS = {
  pending: true,
  planned: true,
  in_progress: true,
  done: true,
  reviewed: true,
  merged: true,
  cancelled: true,
} satisfies Record<TodoStatusBase, true>;
/** The statuses a person (or the assistant) sets by hand; `deployed:<env>` is written by deploys only. */
export const ASSISTANT_TASK_STATUSES = Object.keys(TASK_STATUS_KEYS) as readonly TodoStatusBase[];

const DEPLOY_SUCCESS_ACTION_KEYS = { none: true, promote: true, promote_and_close: true } satisfies Record<DeploySuccessAction, true>;
const DEPLOY_SUCCESS_ACTION_VALUES = Object.keys(DEPLOY_SUCCESS_ACTION_KEYS) as readonly DeploySuccessAction[];

/**
 * How a pull request may be merged — GitHub's three merge methods, the same
 * vocabulary as the Merge button's menu (`MERGE_METHODS` in packages/ui). The
 * UI package depends on this one, so the list cannot be imported from there;
 * the client's executor assigns it to the UI's `MergeMethod` type (a value
 * unknown to the UI fails its typecheck) and its test asserts the two lists
 * are equal, so they move together.
 */
export const ASSISTANT_PR_MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
export type AssistantPrMergeMethod = (typeof ASSISTANT_PR_MERGE_METHODS)[number];

/**
 * The action tools, executed by the requesting client. Descriptions are
 * written for the model; keep them precise about preconditions so it asks
 * before acting on something it cannot identify.
 */
export const ASSISTANT_CLIENT_TOOLS: readonly AssistantToolDefinition[] = [
  {
    name: 'navigate',
    label: 'Opening the page',
    annotations: ACTION_TOOL,
    description:
      'Open a page in the user\'s browser: a project tab, a job, a task, a settings section, the Home hub, a chat room, or the project\'s ' +
      'tool library (`tool_library`, optionally scrolled to one tool\'s card). Use it to take the user WHERE something is done, or to show ' +
      'what you created. The chat stays open beside the page.',
    input_schema: {
      type: 'object',
      properties: { target: NAVIGATE_TARGET_SCHEMA },
      required: ['target'],
    },
  },
  {
    name: 'create_task',
    label: 'Creating a task',
    annotations: ACTION_TOOL,
    description:
      'Create a todo task in a project. Returns the task id. Only when the user asked for a task/todo (not a job) and the project is unambiguous.',
    input_schema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        title: { type: 'string', description: 'Short imperative title, ≤ 80 chars.' },
        description: { type: 'string', description: 'Markdown body: context, acceptance criteria, links to the discussion.' },
      },
      required: ['projectId', 'title'],
    },
  },
  {
    name: 'create_job',
    label: 'Starting a coding agent',
    annotations: ACTION_TOOL,
    description:
      'Start a coding agent on a project — a live job session. Provide either `taskId` (work an existing task) or `prompt` (a new instruction). ' +
      'Every job runs on a task and its own isolated branch: a `prompt` is filed as a new task first (under `title`), then the job starts on it. ' +
      'Returns the job id (and the task id); navigate to it afterwards.',
    input_schema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        prompt: { type: 'string', description: 'What the agent should do; becomes the new task\'s description. Omit when `taskId` is given.' },
        title: { type: 'string', description: 'A short title for the task a `prompt` is filed as. Ignored when `taskId` is given.' },
        taskId: { type: 'string', description: 'An existing task to work on.' },
        agentId: { type: 'string', description: 'A specific agent entity id. Omit to launch a fresh coder.' },
        coder: {
          type: 'string',
          enum: [...ASSISTANT_JOB_CODERS],
          description: 'Which coding CLI a fresh coder runs: `claude-code` (default) or `codex`. Ignored when `agentId` is given.',
        },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'deploy_project',
    label: 'Triggering the deploy',
    annotations: ACTION_TOOL,
    description:
      'Trigger a deploy of a project to one of its configured environments. Call list_deploy_environments first; if the project has none, ' +
      'navigate the user to project_settings › deploy instead. Ask before deploying to production unless the user named it.',
    input_schema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        environmentId: { type: 'string' },
        skipTests: { type: 'boolean' },
      },
      required: ['projectId', 'environmentId'],
    },
  },
  {
    name: 'enable_tool',
    label: 'Adding the tool',
    annotations: ACTION_TOOL,
    description:
      'Add one of RunHQ\'s tools to THIS user\'s tool strip for a project — how you "install" a tool they do not have yet, so it is one ' +
      'click away from now on. Call `list_tools` first for the real ids and to see what they already have. This changes the asking ' +
      'user\'s own arrangement of that project, nothing server-wide: nobody else\'s workspace moves, and no data or integration is touched ' +
      '(a tool that needs a connection still needs it). A tool they already have is left alone. Use it when the answer to what they want ' +
      'is a tool that is not on their strip; `navigate` to `tool_library` instead when they should browse what else there is.',
    input_schema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        tool: { type: 'string', description: `One of: ${NAVIGABLE_TOOLS}` },
      },
      required: ['projectId', 'tool'],
    },
  },
  {
    name: 'open_invite_member',
    label: 'Opening Invite member',
    annotations: ACTION_TOOL,
    description: 'Open the "Invite member" dialog (add users to this server). Requires the user to be an admin.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'open_new_project',
    label: 'Opening New project',
    annotations: ACTION_TOOL,
    description: 'Open the "New project" dialog.',
    input_schema: { type: 'object', properties: {} },
  },

  // ---- tasks & jobs -------------------------------------------------------
  {
    name: 'update_task_status',
    label: 'Updating the task status',
    annotations: ACTION_TOOL,
    description:
      'Set a task\'s status. Read it first (get_task or list_tasks) so you know its title and current status. ' +
      'The lifecycle is pending → planned → in_progress → done (awaiting review) → reviewed → merged; cancelled is terminal. ' +
      'Deploy statuses are written by deploys, never by hand. Moving a task backwards out of merged/deployed asks the user to confirm ' +
      'in their browser, and they may decline — the result says whether the change took.',
    input_schema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        status: { type: 'string', enum: [...ASSISTANT_TASK_STATUSES] },
      },
      required: ['taskId', 'status'],
    },
  },
  {
    name: 'send_job_message',
    label: 'Messaging the coder',
    annotations: ACTION_TOOL,
    description:
      'Say something to the coder on a job — the same composer the user types into. This is how you continue work on an existing job. ' +
      'It never needs the coder to be running: a job that finished its last round is reopened and its coder RESUMED from this message, ' +
      'so never tell the user to press Resume themselves. ' +
      'Read the job chat (read_job_chat) before replying on the user\'s behalf, and only send what the user asked to say. ' +
      'If the result says the message was recorded but no coder started, say exactly that — do not report it as delivered.',
    input_schema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        text: { type: 'string', description: 'The message, verbatim.' },
      },
      required: ['jobId', 'text'],
    },
  },

  // ---- git & pull requests ------------------------------------------------
  {
    name: 'open_pull_request',
    label: 'Opening the pull request',
    annotations: ACTION_TOOL,
    description:
      'Open a pull request for a job\'s branch — the job header\'s "Open PR" button. Read the job first (get_job) so you know its name and branch. ' +
      'Call it WITHOUT confirmPush first: when the branch has commits that are not pushed yet the result says so and nothing is opened; ' +
      'tell the user, and only once they agree call again with confirmPush: true, which pushes the branch\'s existing commits and opens the PR. ' +
      'It never commits: uncommitted files stay behind — the coder (send_job_message) or the user (Terminal) commits them. ' +
      'The PR opens as a draft while the task is below done; update_task_status done un-drafts it. Returns the PR number and URL.',
    input_schema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        confirmPush: { type: 'boolean', description: 'true only after the user agreed to push the branch\'s unpushed commits. Omit on the first call.' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'merge_pull_request',
    label: 'Merging the pull request',
    annotations: ACTION_TOOL,
    description:
      'Merge an open pull request on GitHub — the Merge button. Only when the user explicitly asked to merge, and named the PR or the job/task it belongs to; ' +
      'read list_pull_requests first for the number. A draft PR cannot be merged (update_task_status done un-drafts it), and GitHub refuses ' +
      'a conflicting branch — resolve_pull_request_conflicts starts a coder job for that. Merging also fast-forwards the workspace\'s local base branch when it can.',
    input_schema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        number: { type: 'integer', description: 'The pull request number, from list_pull_requests.' },
        method: {
          type: 'string',
          enum: [...ASSISTANT_PR_MERGE_METHODS],
          description: 'merge (default: a merge commit) | squash | rebase. Use what the user asked for; otherwise the default.',
        },
      },
      required: ['projectId', 'number'],
    },
  },
  {
    name: 'close_pull_request',
    label: 'Closing the pull request',
    annotations: ACTION_TOOL,
    description:
      'Close an open pull request WITHOUT merging it. Only when the user explicitly asked to close it; read list_pull_requests first for the number. ' +
      'The branch and its job are untouched — closing is not cancelling the task.',
    input_schema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, number: { type: 'integer', description: 'From list_pull_requests.' } },
      required: ['projectId', 'number'],
    },
  },
  {
    name: 'audit_pull_request',
    label: 'Auditing the pull request',
    annotations: ACTION_TOOL,
    description:
      'Run an AI audit of a pull request: a headless review of its diff that ends in a pass/fail verdict with issues. It runs in the background; ' +
      'the result comes back through list_pr_audits (poll it — an audit takes a few minutes). Read list_pull_requests first for the number, ' +
      'and list_pr_audits to avoid re-auditing a head that already has a verdict. Returns the audit id.',
    input_schema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, number: { type: 'integer', description: 'From list_pull_requests.' } },
      required: ['projectId', 'number'],
    },
  },
  {
    name: 'fix_pull_request_audit',
    label: 'Starting the fix',
    annotations: ACTION_TOOL,
    description:
      'Start a coder job that fixes a pull request\'s failed audit findings — the "Fix issues" button. It reopens the job behind the PR and hands the coder ' +
      'the audit\'s issues; the fixed branch is pushed and re-audited automatically. Needs a failed audit (list_pr_audits) and a job linked to the PR: ' +
      'when none exists the result says which task to start a job for (create_job with taskId), then call this again. ' +
      'Follow it up with get_job and read_job_chat; navigate the user to the job to watch.',
    input_schema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, number: { type: 'integer', description: 'From list_pull_requests.' } },
      required: ['projectId', 'number'],
    },
  },
  {
    name: 'resolve_pull_request_conflicts',
    label: 'Starting the conflict resolution',
    annotations: ACTION_TOOL,
    description:
      'Start a coder job that resolves a pull request\'s merge conflicts with its base branch and pushes — the "Resolve conflicts in a job" button. ' +
      'It reopens the job behind the PR; when none exists the result says which task to start a job for (create_job with taskId), then call this again. ' +
      'Use it when a merge was refused for conflicts. Follow it up with get_job and read_job_chat; navigate the user to the job to watch.',
    input_schema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, number: { type: 'integer', description: 'From list_pull_requests.' } },
      required: ['projectId', 'number'],
    },
  },
  {
    name: 'start_pr_preview',
    label: 'Starting the preview',
    annotations: ACTION_TOOL,
    description:
      'Start a live preview of a pull request\'s branch in the workspace — the job header\'s "Preview" button. The workspace previews ONE branch at a time: ' +
      'starting another is refused while a preview is running, and the result names who holds it. The preview boots in the background (status preparing → ' +
      'starting → ready); once ready the Preview button on the job opens it, so navigate the user to the job. Read list_pull_requests first for the number.',
    input_schema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, number: { type: 'integer', description: 'From list_pull_requests.' } },
      required: ['projectId', 'number'],
    },
  },

  // ---- projects & deploy --------------------------------------------------
  {
    name: 'create_project',
    label: 'Creating the project',
    annotations: ACTION_TOOL,
    description:
      'Create a blank project on this server (an empty folder with its own tabs, tasks and jobs). Returns the project id and selects it. ' +
      'For a project backed by a GitHub repository use open_new_project instead, which lets the user pick the repo. ' +
      'Only when the user asked for a new project and named it.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name, ≤ 80 chars.' },
        folderName: { type: 'string', description: 'Folder under the workspace root; derived from the name when omitted.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'save_deploy_environments',
    label: 'Saving the deploy environments',
    annotations: ACTION_TOOL,
    description:
      'Replace a project\'s deploy environments — the whole list, so include every environment to keep, each with the `id` and ' +
      'configuration from list_deploy_environments (an omitted id creates a new environment; an unknown id is refused). ' +
      'Rows keep their color when the id matches. To add or change ONE environment use add_deploy_environment or ' +
      'update_deploy_environment instead — they leave the others as they are. ' +
      'Get the rows from analyze_deploy_setup or from the user; confirm the commands with the user before saving. ' +
      'The test command, when given, must pass before the deploy command runs.',
    input_schema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        environments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Existing environment id, from list_deploy_environments. Omit for a new one.' },
              name: { type: 'string', description: 'e.g. "staging", "production".' },
              branch: { type: 'string', description: 'The branch this environment ships, e.g. "main".' },
              command: { type: 'string', description: 'Shell command that performs the deploy; may span lines.' },
              testCommand: { type: 'string', description: 'Shell command run first; a non-zero exit stops the deploy.' },
              onDeploySuccess: {
                type: 'string',
                enum: [...DEPLOY_SUCCESS_ACTION_VALUES],
                description: 'What a successful deploy does to merged tasks: none (default) | promote (mark deployed) | promote_and_close (also close their jobs).',
              },
            },
            required: ['name', 'branch', 'command'],
          },
        },
      },
      required: ['projectId', 'environments'],
    },
  },

  // ---- the edition's own (edition.ts) ------------------------------------
  ...EDITION_ASSISTANT_CLIENT_TOOLS,
];

export const ASSISTANT_CLIENT_TOOL_NAMES: ReadonlySet<string> = new Set(ASSISTANT_CLIENT_TOOLS.map((t) => t.name));

/**
 * The action tools that also run WITHOUT a browser — the set an unattended
 * turn (a chat automation firing: a trigger, a schedule) is offered.
 *
 * Every one of these has a server-side implementation
 * (`UnattendedActionExecutor`) built on the service the attended path reaches
 * through the API anyway: `JobCreator`, `driveJobMessage`, the task service,
 * `executeMergePullRequest`, `DeployService.trigger`. The rest of
 * `ASSISTANT_CLIENT_TOOLS` is attended-only, either because it IS the browser
 * (`navigate`, the `open_*` dialogs, `enable_tool`) or because it writes to
 * the cloud as the asking user, whose session token an unattended turn does
 * not have.
 *
 * An unattended turn is handed only these; a call to anything else is refused
 * with a sentence naming why, so the agent reports it instead of retrying.
 */
export const ASSISTANT_UNATTENDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'create_job',
  'send_job_message',
  'create_task',
  'update_task_status',
  'open_pull_request',
  'merge_pull_request',
  'deploy_project',
]);

/** The client tools an unattended turn may call, as definitions. */
export const ASSISTANT_UNATTENDED_TOOLS: readonly AssistantToolDefinition[] =
  ASSISTANT_CLIENT_TOOLS.filter((t) => ASSISTANT_UNATTENDED_TOOL_NAMES.has(t.name));

/** The one line an unattended turn gets back for a tool that needs a person at the keyboard. */
export const UNATTENDED_TOOL_REFUSAL =
  'This turn is running unattended (a chat automation fired, with nobody at the keyboard), so that action is not available. ' +
  'Say what you would have done and leave it for someone to pick up in the chat.';

// ----------------------------------------------------------------------------
// WebSocket messages
// ----------------------------------------------------------------------------

export type AssistantTurnStatus = 'thinking' | 'tool' | 'done' | 'error' | 'busy';

export type AssistantClientMessage =
  | { type: 'assistant:send'; text: string; context?: AssistantContext }
  | { type: 'assistant:tool_result'; turnId: string; toolUseId: string; ok: boolean; result: unknown };

/**
 * One event of a turn's trace — a line of the coder CLI's stream-json output
 * (`assistant` / `user` messages with thinking, text, tool_use and tool_result
 * blocks; `stream_event` deltas; `result`), or the same shape synthesized by
 * an engine that is not that CLI. It is deliberately the CLI's OWN vocabulary:
 * the client reduces it with the very reducer the job "Formatted" view uses,
 * so a chat turn shows its work the way a job does.
 */
export interface AssistantTraceEvent {
  type: string;
  subtype?: string;
  [key: string]: unknown;
}

/**
 * Whether an agent chat is doing anything right now — the Agent Chat button's
 * count of active chats. A chat is ACTIVE while either holds:
 *
 *  - `working`: a turn is running in it (anyone's, attended or an
 *    automation's) — from the moment the turn takes the room until it lets go;
 *  - `armed`: it has automations armed (triggers + schedules) — it is
 *    monitoring something and will act on its own when it happens.
 *
 * A chat with neither is idle (or done) and is not counted.
 */
export interface ChatActivity {
  working: boolean;
  armed: number;
}

/** Is a chat doing anything — working now, or waiting on something it armed? */
export function isChatActive(activity: ChatActivity | null | undefined): boolean {
  return !!activity && (activity.working || activity.armed > 0);
}

export type AssistantServerMessage =
  | { type: 'assistant:message'; message: AssistantMessage }
  | { type: 'assistant:status'; turnId: string; status: AssistantTurnStatus; label?: string }
  | { type: 'assistant:tool_call'; turnId: string; toolUseId: string; name: string; input: Record<string, unknown> }
  /** A turn's process, live, to everyone viewing the room: thinking, tool calls, results, text. */
  | { type: 'assistant:trace'; channelId: string; turnId: string; agentId: string; seq: number; event: AssistantTraceEvent }
  | { type: 'assistant:trace_end'; channelId: string; turnId: string }
  /** A chat's `ChatActivity` changed (a turn took or released it, an automation was armed or spent), to its viewers. */
  | { type: 'chat:activity'; channelId: string; activity: ChatActivity };
