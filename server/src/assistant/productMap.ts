/**
 * The assistant's map of RunHQ — where each thing is done and how.
 *
 * This is deliberately a curated list rather than something scraped from
 * route tables: the assistant answers "how do I …?" in the product's own
 * words, and each entry names the `navigate` target that takes the user
 * there. It is the ONE place to update when a surface moves. Keep entries
 * short; the prompt renders every one of them on every turn.
 *
 * Surfaces a module owns (tools, deploy, widget, users, sales, marketing, revenue,
 * automations) are NOT listed here: each module describes itself and its readiness
 * says where its setup happens (`modules/`), so the map would only go stale
 * beside it. The TOOL LIBRARY — every tool the product has — is the `tools`
 * module's, which is also where the catalog itself is read from.
 *
 * Targets use the same ids the client validates (`AssistantNavigateTarget`):
 * project tools (whose ids and labels come from the catalog, never from a
 * list kept here), project-settings sections, server-settings sections and
 * Home hub sections.
 */

import { TOOLS, TOOL_IDS, type AssistantNavigateTarget, type ToolId } from '@runhq/server-protocol';

export interface ProductMapEntry {
  /** What the user wants to do, in their words. */
  task: string;
  /** Where it is done — a `navigate` target with `{projectId}` left symbolic. */
  where: string;
  /** How, in one or two sentences. */
  how: string;
}

export const PRODUCT_MAP: readonly ProductMapEntry[] = [
  {
    task: 'See the project at a glance: what needs me, what is running, what shipped',
    where: 'project_tab tab "overview"',
    // Named from the catalog, never spelled out here: the map is rendered to
    // the user on every turn, so a second copy of a label would eventually
    // send people looking for a tab that no longer goes by that name.
    how: `The ${TOOLS.overview.label} tab (the first tool, where a project opens): open tasks, tickets awaiting review, active jobs and needs-help, merged-not-deployed, traffic and revenue, plus quick actions (New job, New task, Deploy).`,
  },
  {
    task: 'Add users / invite teammates to this server',
    where: 'open_invite_member, or server_settings section "team"',
    how: 'Invite by email from the Invite member dialog; roles are assigned under Server settings › Team and defined under Server settings › Roles.',
  },
  {
    task: 'Delete or restore one of the app\'s users, or add a role for them',
    where: 'project_settings section "users" or "roles"',
    how: 'Project settings › Users: the trash icon on a row, or tick rows and Delete; the Deleted tab lists them with Restore. A deleted user stays deleted whatever their app sends, until restored. Teammates can\'t be deleted here. Project settings › Roles › New role makes an app role; Save, then give it to people.',
  },
  {
    task: 'Create a project',
    where: 'open_new_project, or server_settings section "projects"',
    how: 'The New project dialog creates the folder, seeds a #general chat room and the Todo/Preview/Files channels, and can create a GitHub repo.',
  },
  {
    task: 'Delete a project',
    where: 'project_settings section "danger"',
    how: 'Project settings › Danger zone › Delete project. Irreversible; the user confirms there.',
  },
  {
    task: 'Set up git / connect GitHub / change the base branch',
    where: 'project_settings section "github"',
    how: 'Project settings › GitHub links the repo (install the GitHub app if it is not yet), sets the base branch and shows repo health.',
  },
  {
    task: 'Plan work: tasks and tickets',
    where: 'project_tab tab "todo"',
    how: 'The Todo tab lists tasks; create_task adds one. A task can be handed to an agent, which starts a job.',
  },
  {
    task: 'Run an agent on something / start a coding session / "create a job"',
    where: 'project_tab tab "jobs"',
    how: 'create_job starts a coding agent (a job) on a task or a prompt — Claude Code by default, Codex if the user asks for it (`coder`); the Jobs tab shows its terminal and chat. Every job runs on a task and its own branch (a prompt is filed as a task first) and opens a PR when ready.',
  },
  {
    task: 'Review pull requests, branches, worktrees, diffs',
    where: 'project_tab tab "commits"',
    how: 'The Git tab lists PRs (merge, mark ready, audit), branches and worktrees.',
  },
  {
    task: 'Preview the app / open the running dev server',
    where: 'project_tab tab "preview"',
    how: 'The Preview tab hosts the project browser and terminal; PR previews start from the Git tab.',
  },
  {
    task: 'Browse or edit files',
    where: 'project_tab tab "files" (browser) or "editor" (code editor)',
    how: 'Files lists the project folder; Editor is the VS Code-like editor with search.',
  },
  {
    task: 'Secrets and environment variables',
    where: 'project_settings section "secrets" (per project) or server_settings section "secrets" (server-wide)',
    how: 'Secret variables become the project .env for jobs and previews.',
  },
  {
    task: 'Sandboxing, worktree rules, task channels, job retention',
    where: 'project_settings sections "sandbox", "worktreeRules", "channels", "jobs"',
    how: 'Each is a Project settings section.',
  },
  {
    task: 'Agents: create, edit, defaults, tools, prompts',
    where: 'server_settings sections "agents", "agent-defaults", "jobs", "tools", "prompts"',
    how: 'Agents belong to the server, not a project.',
  },
  {
    task: 'Server: general, machine size, security, ports, logs',
    where: 'server_settings sections "general", "machine", "security", "ports", "logs"',
    how: 'Server settings; admin only.',
  },
  {
    task: 'Reports: who did what on tasks, and when — across every project, or one project',
    where: 'server_reports (every project); project_tab tab "reports" (one project)',
    how: 'Server Reports opens from the Reports card on the Server Dashboard; each project also has its own Reports tool. Both show member charts, member stats and the activity log.',
  },
  // The account pages, one entry each, naming what is ON them: a single
  // "account, billing, …" line left the assistant unable to say where the
  // theme is ("none of the RunHQ pages I know about has a theme setting").
  // The Home hub holds every account-level page; Home › Dashboard shows every server.
  {
    task: 'Change my name, profile picture or language',
    where: 'home section "settings/account"',
    how: 'Home › Settings › Account: picture, username, email, language.',
  },
  {
    task: 'Change the theme / appearance / dark or light mode',
    where: 'home section "settings/appearance"',
    how: 'Home › Settings › Appearance: Dark, Daylight or Sand, saved on this device. Also one click away in the account menu (your name, top right).',
  },
  {
    task: 'Choose the transcription engine for dictation (Claude, Codex, ElevenLabs, Deepgram, OpenAI, browser); pick the microphone; dictate when New job opens',
    where: 'home section "settings/voice"',
    how: 'Home › Settings › Voice. ElevenLabs, Deepgram and OpenAI are billed to the workspace owner\'s credit per hour of audio; prices are beside each. The engine follows the person on this workspace; the microphone and the New job switch are saved on this device.',
  },
  {
    task: 'Password, two-factor (authenticator app, recovery codes), passkeys, sign-in activity, sign out everywhere',
    where: 'home section "settings/security"',
    how: 'Home › Settings › Security.',
  },
  {
    task: 'Notification preferences: when a job I am on needs help or finishes',
    where: 'home section "settings/notifications"',
    how: 'Home › Settings › Notifications.',
  },
  {
    task: 'Connect my own browser to this workspace (for jobs started with "Use my browser")',
    where: 'home section "settings/remote-browser"',
    how: 'Home › Settings › Browser.',
  },
  {
    task: 'Add, rename, reconnect or remove my own computers (a laptop, a Mac mini, a Linux box) that run workspaces; run a new workspace on one of them',
    where: 'home section "settings/computers"',
    how: 'Home › Settings › Computers: Add a computer (one line to run on it, or Add this computer in RunHQ desktop). New workspace › Where it runs then lists each computer.',
  },
  {
    task: 'Plan, credit, buying credit, payment card, invoices',
    where: 'home section "settings/billing"',
    how: 'Home › Settings › Billing.',
  },
  {
    task: 'What I have been billed for, across every server I own',
    where: 'home section "settings/usage"',
    how: 'Home › Settings › Usage.',
  },
  {
    task: 'Keyboard shortcuts; the RunHQ version I am running',
    where: 'home sections "settings/shortcuts", "settings/about"',
    how: 'Home › Settings › Shortcuts and › About.',
  },
  {
    task: 'Chat: start a chat, switch chats, move a chat to a project, configure or delete a room',
    where: 'the chat sidebar on the right (the Help button at the top right of every page): its header picks the chat (New chat / an existing room) and the project the chat belongs to (server-wide, or one project); a room\'s ⋯ menu has Channel settings / Delete channel',
    how: 'A new chat becomes a room on its first message (any member who may send messages); I answer every message in a chat started that way. In other rooms, `/agent …` summons me. Deleting or configuring a room needs manage_channel. @mention teammates with @ in the composer.',
  },
];

/** The map rendered for the system prompt. */
export function renderProductMap(entries: readonly ProductMapEntry[] = PRODUCT_MAP): string {
  return entries.map((e) => `- ${e.task}\n  where: ${e.where}\n  how: ${e.how}`).join('\n');
}

/** Human labels for `navigate` targets — used to summarise an action ("Opened Server settings › Team"). */
export function describeNavigateTarget(target: AssistantNavigateTarget): string {
  switch (target.kind) {
    case 'project_tab': return `Opened the ${TAB_LABELS[target.tab] ?? target.tab} tab`;
    case 'job': return 'Opened the job';
    case 'task': return 'Opened the task';
    case 'project_settings':
      return ['Opened Project settings', ...(target.section ? [humanize(target.section)] : []), ...(target.tab ? [humanize(target.tab)] : [])].join(' › ');
    case 'server_settings': return `Opened Server settings${target.section ? ` › ${humanize(target.section)}` : ''}`;
    case 'home': return `Opened Home${target.section ? ` › ${humanize(target.section.replace(/^settings\//, ''))}` : ''}`;
    case 'dashboard': return 'Opened the Dashboard';
    case 'server_reports': return 'Opened Server Reports';
    case 'chat_room': return 'Opened the chat room';
    case 'tool_library': {
      const tool = TAB_LABELS[target.tool ?? ''];
      return tool ? `Opened the tool library at ${tool}` : 'Opened the tool library';
    }
  }
}

/**
 * A tool id as its name — read from the catalog, so a tool that is added,
 * renamed or retired never leaves an action log saying "Opened the commits
 * tab". Every tool is here, parked ones included: `navigate` may not offer
 * them, but a saved layout or an old link can still land on one and it
 * should be named properly when it does.
 */
const TAB_LABELS: Record<string, string> = Object.fromEntries(TOOL_IDS.map((id: ToolId) => [id, TOOLS[id].label]));

function humanize(section: string): string {
  const words = section.replace(/[-_]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
