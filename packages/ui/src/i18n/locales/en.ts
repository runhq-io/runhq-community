/**
 * The English catalog: every namespace, one module. English is the fallback
 * locale, so a host bundles it with the code that renders text (resources.ts).
 */
import enCommon from './en/common.json';
import enAuth from './en/auth.json';
import enWelcome from './en/welcome.json';
import enCommunity from './en/community.json';
import enServer from './en/server.json';
import enInvite from './en/invite.json';
import enModeration from './en/moderation.json';
import enSettings from './en/settings.json';
import enJoin from './en/join.json';
import enAgents from './en/agents.json';
import enChannels from './en/channels.json';
import enServerConfig from './en/serverConfig.json';
import enProjects from './en/projects.json';
import enSecurity from './en/security.json';
import enChat from './en/chat.json';
import enConnection from './en/connection.json';
import enSidebar from './en/sidebar.json';
import enProcesses from './en/processes.json';
import enDebug from './en/debug.json';
import enWorkflowCanvas from './en/workflowCanvas.json';
import enNetwork from './en/network.json';
import enAppUpdate from './en/appUpdate.json';
import enDictation from './en/dictation.json';
import enPush from './en/push.json';
import enCoderChat from './en/coderChat.json';
import enCoderActions from './en/coderActions.json';
import enDeploySettings from './en/deploySettings.json';
import enProjectShell from './en/projectShell.json';
import enJobs from './en/jobs.json';
import enNewJob from './en/newJob.json';
import enNewTask from './en/newTask.json';
import enTerminal from './en/terminal.json';
import enJobConfirm from './en/jobConfirm.json';
import enJobMerge from './en/jobMerge.json';
import enJobPreview from './en/jobPreview.json';
import enTickets from './en/tickets.json';
import enComputers from './en/computers.json';
import enFiles from './en/files.json';
import enPlan from './en/plan.json';

export const en = {
  common: enCommon,
  auth: enAuth,
  welcome: enWelcome,
  server: enServer,
  invite: enInvite,
  moderation: enModeration,
  settings: enSettings,
  join: enJoin,
  agents: enAgents,
  channels: enChannels,
  serverConfig: enServerConfig,
  projects: enProjects,
  security: enSecurity,
  chat: enChat,
  connection: enConnection,
  sidebar: enSidebar,
  processes: enProcesses,
  debug: enDebug,
  workflowCanvas: enWorkflowCanvas,
  network: enNetwork,
  appUpdate: enAppUpdate,
  dictation: enDictation,
  push: enPush,
  coderChat: enCoderChat,
  coderActions: enCoderActions,
  deploySettings: enDeploySettings,
  projectShell: enProjectShell,
  jobs: enJobs,
  newJob: enNewJob,
  newTask: enNewTask,
  terminal: enTerminal,
  jobConfirm: enJobConfirm,
  jobMerge: enJobMerge,
  jobPreview: enJobPreview,
  tickets: enTickets,
  computers: enComputers,
  files: enFiles,
  plan: enPlan,
  community: enCommunity,
} as const;
