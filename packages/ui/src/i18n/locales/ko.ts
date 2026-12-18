/**
 * The Korean catalog: every namespace, one module, so a host can load it only
 * when Korean is the language in use (the web client does — client/src/i18n).
 */
import koCommon from './ko/common.json';
import koAuth from './ko/auth.json';
import koWelcome from './ko/welcome.json';
import koCommunity from './ko/community.json';
import koServer from './ko/server.json';
import koInvite from './ko/invite.json';
import koModeration from './ko/moderation.json';
import koSettings from './ko/settings.json';
import koJoin from './ko/join.json';
import koAgents from './ko/agents.json';
import koChannels from './ko/channels.json';
import koServerConfig from './ko/serverConfig.json';
import koProjects from './ko/projects.json';
import koSecurity from './ko/security.json';
import koChat from './ko/chat.json';
import koConnection from './ko/connection.json';
import koSidebar from './ko/sidebar.json';
import koProcesses from './ko/processes.json';
import koDebug from './ko/debug.json';
import koWorkflowCanvas from './ko/workflowCanvas.json';
import koNetwork from './ko/network.json';
import koAppUpdate from './ko/appUpdate.json';
import koDictation from './ko/dictation.json';
import koPush from './ko/push.json';
import koCoderChat from './ko/coderChat.json';
import koCoderActions from './ko/coderActions.json';
import koDeploySettings from './ko/deploySettings.json';
import koProjectShell from './ko/projectShell.json';
import koJobs from './ko/jobs.json';
import koNewJob from './ko/newJob.json';
import koNewTask from './ko/newTask.json';
import koTerminal from './ko/terminal.json';
import koJobConfirm from './ko/jobConfirm.json';
import koJobMerge from './ko/jobMerge.json';
import koJobPreview from './ko/jobPreview.json';
import koTickets from './ko/tickets.json';
import koComputers from './ko/computers.json';
import koFiles from './ko/files.json';
import koPlan from './ko/plan.json';

export const ko = {
  common: koCommon,
  auth: koAuth,
  welcome: koWelcome,
  server: koServer,
  invite: koInvite,
  moderation: koModeration,
  settings: koSettings,
  join: koJoin,
  agents: koAgents,
  channels: koChannels,
  serverConfig: koServerConfig,
  projects: koProjects,
  security: koSecurity,
  chat: koChat,
  connection: koConnection,
  sidebar: koSidebar,
  processes: koProcesses,
  debug: koDebug,
  workflowCanvas: koWorkflowCanvas,
  network: koNetwork,
  appUpdate: koAppUpdate,
  dictation: koDictation,
  push: koPush,
  coderChat: koCoderChat,
  coderActions: koCoderActions,
  deploySettings: koDeploySettings,
  projectShell: koProjectShell,
  jobs: koJobs,
  newJob: koNewJob,
  newTask: koNewTask,
  terminal: koTerminal,
  jobConfirm: koJobConfirm,
  jobMerge: koJobMerge,
  jobPreview: koJobPreview,
  tickets: koTickets,
  computers: koComputers,
  files: koFiles,
  plan: koPlan,
  community: koCommunity,
} as const;
