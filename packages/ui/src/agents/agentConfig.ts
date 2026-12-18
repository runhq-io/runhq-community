import type { AgentCharacter, PermissionFlag } from '@runhq/server-protocol';

/** Selectable agent characters (excludes the legacy `worker` alias). */
export const AGENT_CHARACTER_IDS: AgentCharacter[] = ['bot', 'dog', 'fish', 'lobster', 'man', 'witch', 'woman'];

/** i18n label keys (namespace `agents`) for each character. */
export const AGENT_CHARACTER_LABEL_KEYS: Record<string, string> = {
  bot: 'charBot', dog: 'charDog', fish: 'charFish', lobster: 'charLobster',
  man: 'charMan', witch: 'charWitch', woman: 'charWoman',
};

/** Per-character sprite-sheet frame dimensions (ported from web CHARACTER_CONFIGS). */
export const AGENT_SPRITE_FRAMES: Record<string, { frameWidth: number; frameHeight: number }> = {
  bot: { frameWidth: 26, frameHeight: 26 },
  dog: { frameWidth: 31, frameHeight: 23 },
  fish: { frameWidth: 35, frameHeight: 26 },
  lobster: { frameWidth: 31, frameHeight: 25 },
  man: { frameWidth: 34, frameHeight: 27 },
  witch: { frameWidth: 44, frameHeight: 28 },
  woman: { frameWidth: 23, frameHeight: 24 },
};

/** Selectable models. `labelKey` resolves in the `agents` i18n namespace. */
export const AGENT_MODEL_OPTIONS: { value: string; labelKey: string }[] = [
  { value: 'claude-sonnet-4-6', labelKey: 'modelClaudeSonnet' },
  { value: 'claude-opus-4-6', labelKey: 'modelClaudeOpus' },
  { value: 'claude-haiku-4-5-20251001', labelKey: 'modelClaudeHaiku' },
];

export type AgentToolCategory =
  | 'terminal' | 'files' | 'agent_chat' | 'ssh' | 'memory'
  | 'tasks' | 'user' | 'skills' | 'configuration' | 'monitoring';

/** Concrete tool ids per category (ported verbatim from web). */
export const AGENT_TOOL_CATEGORIES: Record<AgentToolCategory, readonly string[]> = {
  terminal: ['terminal_run'],
  files: ['write_file', 'read_file', 'list_files', 'delete_file', 'find_files', 'search_files'],
  agent_chat: ['chat_send_message', 'chat_read_messages'],
  ssh: ['ssh_connect', 'ssh_run', 'ssh_disconnect'],
  memory: ['remember', 'forget'],
  tasks: ['task_get', 'task_status', 'task_comment', 'task_list'],
  user: ['ask_user', 'ask_choice', 'task_complete', 'job_status'],
  skills: ['skill_list', 'skill_read', 'skill_write', 'skill_search'],
  configuration: ['update_config'],
  monitoring: [],
};

/** Display + behavior metadata per category (no icon refs — those stay platform-local). */
export const AGENT_TOOL_CATEGORY_META: Record<AgentToolCategory, {
  labelKey: string; descKey: string; interactive: boolean; canOpenOnStartup: boolean;
}> = {
  terminal: { labelKey: 'toolTerminal', descKey: 'toolTerminalDesc', interactive: true, canOpenOnStartup: true },
  files: { labelKey: 'toolFiles', descKey: 'toolFilesDesc', interactive: true, canOpenOnStartup: true },
  // No startup option: the agent chat pane was removed from the job UI, so
  // "open on startup" would open nothing. The tool permissions still apply.
  agent_chat: { labelKey: 'toolAgentChat', descKey: 'toolAgentChatDesc', interactive: true, canOpenOnStartup: false },
  ssh: { labelKey: 'toolSSH', descKey: 'toolSSHDesc', interactive: false, canOpenOnStartup: false },
  memory: { labelKey: 'toolMemory', descKey: 'toolMemoryDesc', interactive: false, canOpenOnStartup: false },
  tasks: { labelKey: 'toolTasks', descKey: 'toolTasksDesc', interactive: false, canOpenOnStartup: false },
  user: { labelKey: 'toolUserInteraction', descKey: 'toolUserInteractionDesc', interactive: false, canOpenOnStartup: false },
  skills: { labelKey: 'toolSkills', descKey: 'toolSkillsDesc', interactive: false, canOpenOnStartup: false },
  configuration: { labelKey: 'toolConfiguration', descKey: 'toolConfigurationDesc', interactive: false, canOpenOnStartup: false },
  monitoring: { labelKey: 'toolMonitoring', descKey: 'toolMonitoringDesc', interactive: false, canOpenOnStartup: false },
};

export const AGENT_TEMPLATE_VARIABLES: { name: string; description: string }[] = [
  { name: '{{TASK_ID}}', description: 'Task ID (legacy values look like todo_abc123; synced tasks may be UUIDs)' },
  { name: '{{TASK_TITLE}}', description: 'Todo title / subject line' },
  { name: '{{TASK_DESCRIPTION}}', description: 'Todo description body' },
  { name: '{{ALL_TASK_DETAILS}}', description: 'Full task context: title, description, comments, and attachments' },
  { name: '{{PROJECT_PATH}}', description: 'Project working directory path' },
  { name: '{{JOB_ID}}', description: 'Job ID for this assignment' },
  { name: '{{AGENT_NAME}}', description: 'Name of the agent running the job' },
];

export const AGENT_COMMAND_PRESETS: { label: string; command: string }[] = [
  { label: 'Start Claude Code with task details', command: 'claude {{ALL_TASK_DETAILS}} --dangerously-skip-permissions --name task:{{TASK_ID}}' },
  { label: 'Start Codex with task details', command: 'codex --sandbox danger-full-access --ask-for-approval never {{ALL_TASK_DETAILS}}' },
];

export const AGENT_MCP_PRESETS: { label: string; config: Record<string, unknown> }[] = [
  { label: 'Twitter', config: { twitter: { command: 'npx', args: ['-y', 'twitter-openclaw'] } } },
];

export const AGENT_PERMISSION_FLAGS: PermissionFlag[] = ['view_agent', 'interact_agent', 'manage_agent', 'delete_agent'];
