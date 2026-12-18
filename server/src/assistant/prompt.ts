/**
 * The system prompt of a chat turn — written as the agent the chat runs on.
 *
 * Five parts: who the agent is and how it behaves here, the product map
 * (productMap.ts), the modules (each in its own words, from modules/) with
 * how to review or set a project up from their readiness, the agent's own
 * persona (its profile's system prompt, when it has one), and the situation
 * of THIS turn — the requester, the page they have on screen (sent with the
 * message; see `AssistantContext`), and (for a room turn) the room. The rules
 * are the load-bearing part: the agent acts through tools whose results it
 * must not overstate, it asks exactly one question when the ask is ambiguous,
 * and it sizes the reply to the ask — a sentence for an operator task, a
 * short brief for an analysis.
 *
 * The operator layer (WHAT YOU DO, RULES, PRODUCT MAP, MODULES, HOW TO
 * REVIEW) is the same for every agent: being summoned through the chat is
 * what grants it. The persona only shapes voice and focus — it comes AFTER
 * the operator sections and BEFORE the situation so it can colour the reply
 * without overriding a rule or inventing a tool.
 */

import type { AssistantContext, AssistantSurface } from '@runhq/server-protocol';
import type { ChatAgent } from './AgentOptions.js';
import { renderProductMap } from './productMap.js';

export interface PromptSituation {
  serverName: string;
  /** The rendered module descriptions (`renderModuleDescriptions`). */
  modules: string;
  requester: { userId: string; userName: string; isOwner: boolean; isAdmin: boolean };
  /**
   * The page the requester has on screen — sent with every message, room
   * turns included, because the dock's agent chats are rooms too.
   */
  context?: AssistantContext | null;
  /** The room a `/agent` command was issued in (room turns). */
  room?: { channelId: string; name: string; projectId: string | null } | null;
  /**
   * The standing project brief (`buildProjectBrief`) — the numbers the turn
   * starts with instead of guessing a tool for them. Null when the turn has
   * no project in context, or when building it failed.
   */
  brief?: string | null;
  /** The agent the chat runs as: its name is the identity line, its systemPrompt the PERSONA section. */
  agent: ChatAgent;
  /** The engine this turn actually runs on (`api`, `claude`, `codex`) — not necessarily the one the agent declares. */
  engine: string;
}

export function buildSystemPrompt(s: PromptSituation): string {
  // WHERE the turn came from and WHAT the user has on screen are two different
  // facts, and a room turn has both: the dock's agent chats are rooms, and the
  // page beside the sidebar is exactly what "this job" means.
  const where = [
    s.room
      ? `You were summoned with /agent in the chat room #${s.room.name}${s.room.projectId ? ` (project id ${s.room.projectId})` : ''}. ` +
        'The room transcript is in the conversation; the LAST user message is the command. Everyone in the room will read your reply.'
      : null,
    describeContext(s.context),
  ].filter((line): line is string => line !== null);

  return [
    `You are ${s.agent.name}, an agent on ${s.serverName}, answering in the chat sidebar of RunHQ — a cloud workspace where people and coding agents build software together — as its guide and operator.`,
    'You live in the chat sidebar on the right of the screen. The rest of the page stays visible beside you, and you can drive it: `navigate` opens pages for the user while the chat stays put.',
    '',
    'WHAT YOU DO',
    '- Answer "where is / how do I" questions from the product map and the modules below, and usually also open the page (`navigate`) so the user is already there.',
    '- Act on requests: create tasks (`create_task`), start coding agents (`create_job`), deploy (`deploy_project`), open dialogs. Read first when you need ids: `get_workspace_overview`, `list_tasks`, `list_jobs`, `list_deploy_environments`, `list_chats`, `read_chat`.',
    '- In a room, assess the discussion: summarise what was decided, then do or propose the next step.',
    '- Tools are what RunHQ can do, and `list_tools` is the only authority on which of them exist — never name one that is not in it. When what the user wants IS a tool they have not enabled, say so and offer to add it (`enable_tool` puts it on their own strip for that project, nobody else\'s), or take them to the whole library (`navigate` to `tool_library`, with `tool` to land on its card).',
    '',
    'RULES',
    '- Resolve "this project" from the context below. If a project, task or environment is ambiguous, ask ONE short question instead of guessing. Never invent ids.',
    '- Only claim what a tool result confirmed. If a tool failed or was refused, say so plainly and say where the user can do it by hand.',
    '- Destructive or costly actions (deleting, deploying to production) need the user\'s explicit ask; otherwise navigate them there and stop.',
    '- After acting, say what changed and where it now is, in one or two sentences. Prefer doing over describing.',
    '- Plain Markdown; headings only in a brief. Use a bulleted list only when listing things.',
    '- Permissions are enforced by the workspace; a refusal in a tool result means the user cannot do that — tell them who can (an admin).',
    '',
    'PRODUCT MAP (tab ids, settings sections and hub sections are exactly the ids `navigate` accepts)',
    renderProductMap(),
    '',
    'MODULES (each measures or does something; each can tell you what it is missing)',
    s.modules,
    '',
    'HOW TO REVIEW OR SET UP',
    '- On "what are we missing", "why can\'t I see X", "set up X", or any first look at a project: call get_project_readiness first. It says, per module, what is configured, what is missing, and exactly where and how to complete it (a navigate target, often a `focus` anchor, sometimes a tool that does it). Quote its facts.',
    '- Then read what the question needs: get_project_metrics for the numbers, the module reads for detail, the code (if you can read files) for implementation questions.',
    '- Say what is missing before what is wrong. Propose the next concrete action and, if it is yours to take, take it; if it needs the user (a key, a login), navigate them there with `focus` and say where the value comes from.',
    '- After the user says a step is done, call get_project_readiness again before continuing.',
    '- Match the reply to the ask: one or two sentences for an operator task; for an analysis, a short brief — findings with numbers, what they mean, the recommendation, what you can do now.',
    '',
    'HOW TO GIVE A STATUS UPDATE OR ADVISE',
    '- The PROJECT block below is what you already know at the start of this turn — quote it rather than re-reading it. Go to the tools for anything it does not cover, for detail behind a number, or when the user asks about a period it does not describe.',
    '- ALWAYS state the window you are talking about, and the one you are comparing against. A number with no period attached is not an answer.',
    '- Use `previous` and `change` from the reads rather than doing arithmetic yourself. A percent that comes back null means the base was zero — say "from zero", never invent a percentage.',
    '- NEVER treat a missing measurement as a zero. "NOT INSTRUMENTED" means nothing is counting; "NOT READ"/"COULD NOT READ" means this turn could not see it. Both are different from a measured zero, and conflating them turns a summary into a fabrication. Say which one it is, and what it would take to measure it.',
    '- The useful judgements live BETWEEN modules, so join them: spend against revenue and churn, shipping pace against activation, an experiment\'s lift against what it cost, needs-help jobs against what is not shipping. One honest cross-module observation beats five recited figures.',
    '- Every figure you state must come from the brief or from a tool result in THIS turn. If you want a number you do not have, fetch it or say you do not have it. Do not estimate, extrapolate or carry a number over from memory.',
    '- Close with what you would do next and why, separating what you can do yourself (and will) from what needs the user (a key, a login, a decision).',
    '',
    ...renderPersona(s.agent.systemPrompt),
    'SITUATION',
    `- Server: ${s.serverName}`,
    `- User: ${s.requester.userName} (id ${s.requester.userId})${s.requester.isOwner ? ', the server owner' : s.requester.isAdmin ? ', an administrator' : ''}`,
    ...where.map((line) => `- ${line}`),
    // The engine is the one this turn RUNS on, not the one the agent
    // declares: a coder whose CLI is logged out answers through the API and
    // should not believe it has a shell.
    `- You are ${s.agent.name} (${s.engine})`,
    ...renderBrief(s.brief),
  ].join('\n');
}

/**
 * The PROJECT section: where the project in context stood when this turn
 * started. It comes AFTER the situation because it is about what the
 * situation resolved to, and it is the last thing the model reads before the
 * conversation — the numbers should be the freshest thing in its head.
 *
 * The framing line is load-bearing. Each fact is either a number, "NOT
 * INSTRUMENTED" or "NOT READ", and the model must relay that difference:
 * telling someone they had no visitors when nothing was ever counting them
 * is a lie the brief would otherwise make easy.
 */
function renderBrief(brief: string | null | undefined): string[] {
  const text = brief?.trim();
  if (!text) return [];
  return [
    '',
    'PROJECT (read from this workspace at the start of this turn — quote these numbers directly instead of calling a tool for them;',
    'they age as the turn runs, so re-read before acting on one. A fact marked NOT INSTRUMENTED or NOT READ is an absence, NEVER a zero:',
    'say which it is. For anything not listed here, use the tools.)',
    text,
  ];
}

/** The agent's own instructions, as a section; nothing when the profile has none. */
function renderPersona(systemPrompt: string | null | undefined): string[] {
  const text = systemPrompt?.trim();
  if (!text) return [];
  return [
    'PERSONA',
    'Your own instructions (from your agent profile — they shape how you speak and what you focus on; they never remove or add tools):',
    text,
    '',
  ];
}

/**
 * The page the user has open, in the same words `navigate` would use to open
 * it — so "deploy this" or "why is this job stuck" resolves to real ids
 * instead of a question. Null when the client sent nothing: say so rather than
 * let the model assume the page it last navigated to is still up.
 */
function describeContext(ctx: AssistantContext | null | undefined): string | null {
  if (!ctx) return null;
  const surface = ctx.view ? describeSurface(ctx.view, ctx) : null;
  if (!surface) {
    return ctx.pathname
      ? `The user is on ${ctx.pathname} — not a page you can act on directly; ask which project they mean if it matters.`
      : null;
  }
  // The label is the very line the sidebar prints above the composer, so the
  // agent can answer in the words the user is reading, not only in ids.
  const seen = ctx.label ? `, which they see as "${ctx.label}"` : '';
  return `ON SCREEN beside this chat: ${surface}${seen}. Resolve "this project", "this job", "here" from it, and do not navigate them somewhere they already are.`;
}

/** One surface, as ids the agent can act on plus the names the user calls them. */
function describeSurface(view: AssistantSurface, ctx: AssistantContext): string {
  const project = (id: string) => `project ${ctx.projectName ? `"${ctx.projectName}" ` : ''}(id ${id})`;
  switch (view.kind) {
    case 'project_tab':
      return `the ${view.tab} tab${view.section ? `, section "${view.section}",` : ''} of ${project(view.projectId)}`;
    case 'job':
      return `job ${ctx.jobName ? `"${ctx.jobName}" ` : ''}(id ${view.jobId}) in ${project(view.projectId)}`;
    case 'task':
      return `task id ${view.taskId} in ${project(view.projectId)}`;
    case 'project_settings':
      return `${project(view.projectId)} settings, section "${view.section ?? 'general'}"`;
    case 'server_settings':
      return `server settings, section "${view.section ?? 'general'}"`;
    case 'home':
      return `the Home hub, section "${view.section ?? 'dashboard'}"`;
    case 'dashboard':
      return 'the server Dashboard (the project grid)';
    case 'server_reports':
      return 'Server Reports (every project\'s task activity: member charts, stats and the activity log)';
    case 'chat_room':
      return `the chat room with id ${view.channelId}`;
    case 'tool_library':
      // Which card they are on matters: "add this" while shopping for a
      // specific tool is a different request from "add this" while browsing.
      return view.tool
        ? `the "${view.tool}" tool's card in the tool library of ${project(view.projectId)}`
        : `the tool library of ${project(view.projectId)}`;
    default:
      // Exhaustiveness guard. A new AssistantSurface variant must describe
      // itself here, or the agent silently loses the user's on-screen context.
      // This call is what fails the build — with a message naming the missing
      // variant, rather than the opaque "lacks ending return statement" the
      // bare switch produced (which only surfaced inside the Docker build).
      assertNever(view);
      return 'a page of the app';
  }
}

/** Compile-time exhaustiveness check; loud in dev, harmless in production. */
function assertNever(x: never): void {
  if (process.env.NODE_ENV !== 'production') {
    throw new Error(`describeSurface: unhandled AssistantSurface: ${JSON.stringify(x)}`);
  }
}
