/**
 * Tool Executor Interface & Types
 *
 * Defines the interface for executing tools and the result types.
 * The actual implementation is in server/src/services/ToolLoopRunner.ts
 */

// ============================================================================
// Tool Result Types
// ============================================================================

export interface ToolResult {
  success: boolean;
  error?: string;
  message?: string;

  // For terminal tools - command output
  output?: string;
  exitCode?: number;
  sessionId?: string;
  /** True when terminal_read targets a session with an active AI CLI (Claude Code, etc.) */
  hasActiveAiCli?: boolean;
  terminals?: Array<{
    id: string;
    cwd: string;
    createdAt: string;
    lastActivity: string;
  }>;

  // For SSH tools - signals missing credentials
  needsCredentials?: boolean;

  // For ask_user - signals we need user input
  waitingForUser?: boolean;

  // For ask_choice - signals we need user to pick an option
  choiceRequest?: {
    question: string;
    options: string[];
    context?: string;
    allowCustom: boolean;
  };

  // For propose_workers - signals we need user to select which workers to create
  workerProposalRequest?: {
    workers: Array<{
      name: string;
      jobTitle: string;
      description: string;
      instructions: string;
    }>;
    context?: string;
  };

  // For task_complete
  completed?: boolean;
  summary?: string;

  // For stop_chat
  stopped?: boolean;
  delegatedTerminalId?: string | null;

  // ============================================================================
  // Login & Authentication Results
  // ============================================================================

  // For detect_login_form
  loginForm?: {
    detected: boolean;
    hasUsernameField: boolean;
    hasPasswordField: boolean;
    hasRememberMe: boolean;
    hasSubmitButton: boolean;
    formAction?: string;
    oauthProviders?: string[];
  };

  // For detect_bot_challenge
  botChallenge?: {
    detected: boolean;
    type?: 'captcha' | 'cloudflare' | 'hcaptcha' | 'recaptcha' | 'other';
    description?: string;
  };

  // For wait_for_mfa - signals UI to show MFA prompt
  mfaRequest?: {
    requestId: string;
    mfaType: 'totp' | 'sms' | 'push' | 'email' | 'hardware_key' | 'unknown';
    instructions?: string;
    waitingForMFA: boolean;
  };

  // For initiate_oauth - result of clicking OAuth button
  oauthResult?: {
    initiated: boolean;
    provider: string;
    waitingForOAuth: boolean;
    newWindowOpened?: boolean;
  };

  // For check_session
  sessionInfo?: {
    hasSession: boolean;
    isAuthenticated: boolean;
    username?: string;
    displayName?: string;
    avatarUrl?: string;
    sessionAge?: number;
  };

  // ============================================================================
  // Configuration Results
  // ============================================================================

  // For configure_periodic_check, configure_triggers
  configUpdated?: Record<string, unknown>;
  currentConfig?: Record<string, unknown>;

  // ============================================================================
  // Memory Results
  // ============================================================================
  remembered?: boolean;
  forgotten?: boolean;

  // ============================================================================
  // File Results
  // ============================================================================
  files?: Array<{ name: string; path: string; isDirectory: boolean; size?: number }>;
  content?: string;
  matches?: Array<{ file: string; line: number; content: string; context?: string[] }>;

  // ============================================================================
  // Worker Results
  // ============================================================================
  workerId?: string;
  workers?: Array<{
    id: string;
    name: string;
    description?: string;
    status: string;
    lastObjective?: string;
    updatedAt?: string;
  }>;
  standupSummary?: {
    workers: Array<{
      id: string;
      name: string;
      status: string;
      currentTask?: string;
      progress?: string;
      blocker?: string;
      updatedAt?: string;
      recentActivity?: string[];
      isStale: boolean;
    }>;
    summary: string;
  };

  // ============================================================================
  // Skill Results
  // ============================================================================
  skills?: Array<{ name: string; description: string }>;
  skill?: { name: string; content: string };

  // ============================================================================
  // Graph Mutation Results
  // ============================================================================
  /** Returned by graph_add_node — the newly-created node's id. */
  nodeId?: string;
  /** Returned by graph_add_edge — the newly-created edge's id. */
  edgeId?: string;
  /** Generic acknowledgement flag returned by graph_update_node, graph_delete_node, graph_delete_edge. */
  ok?: boolean;

}

// ============================================================================
// Tool Executor Interface
// ============================================================================

/**
 * Interface for executing tools.
 * Implementations provide the actual logic for each tool type.
 */
export interface ToolExecutor {
  /**
   * Execute a tool by name with the given input.
   * @param toolName The name of the tool to execute
   * @param input The input parameters for the tool
   * @returns The result of the tool execution
   */
  execute(toolName: string, input: Record<string, unknown>): Promise<ToolResult>;
}

// ============================================================================
// Service Dependencies Interface
// ============================================================================

/**
 * Dependencies required by the ToolExecutor.
 * These are provided by the RunHQ server services.
 */
export interface ToolExecutorDeps {
  // Terminal operations
  terminalRun: (command: string, timeout?: number) => Promise<{ output: string; exitCode: number }>;

  // SSH operations
  sshConnect?: (host: string, username: string, port: number, credential: {
    password?: string;
    privateKey?: string;
    passphrase?: string;
  }) => Promise<{ success: boolean; error?: string }>;
  sshRun?: (command: string, timeout?: number) => Promise<{
    output: string;
    stderr: string;
    exitCode: number;
  }>;
  sshDisconnect?: () => Promise<void>;
  sshLookupCredential?: (host: string, username: string) => Promise<{
    password?: string;
    privateKey?: string;
    passphrase?: string;
  } | null>;

  // File operations
  writeFile?: (path: string, content: string, append?: boolean) => Promise<void>;
  readFile?: (path: string) => Promise<string>;
  listFiles?: (path?: string) => Promise<Array<{ name: string; path: string; isDirectory: boolean; size?: number }>>;
  deleteFile?: (path: string) => Promise<void>;
  findFiles?: (pattern: string, scope: 'server' | 'project') => Promise<Array<{ path: string; size: number }>>;
  searchFiles?: (pattern: string, options: { glob?: string; scope: 'server' | 'project'; contextLines?: number }) => Promise<Array<{ file: string; line: number; content: string; context?: string[] }>>;

  // Project file operations
  readProjectFile?: (path: string) => Promise<string>;
  listProjectFiles?: (path?: string) => Promise<Array<{ name: string; path: string; isDirectory: boolean; size?: number }>>;
  writeProjectFile?: (path: string, content: string) => Promise<void>;
  appendToProjectFile?: (path: string, content: string) => Promise<void>;

  // Memory operations
  appendToWorkerContext?: (section: 'corrections' | 'procedures' | 'facts', content: string, critical?: boolean) => Promise<void>;
  removeFromWorkerContext?: (content: string) => Promise<boolean>;

  // Configuration operations
  setPeriodicInterval?: (intervalMs: number | null) => void;
  getPeriodicInterval?: () => number | null;
  updateTriggerConfig?: (updates: Record<string, unknown>) => void;
  getTriggerConfig?: () => Record<string, unknown>;

  // Worker operations (Operator only)
  isOperator?: boolean;
  spawnWorker?: (request: { name: string; jobTitle: string; instructions: string }) => Promise<{ success: boolean; workerId?: string; error?: string }>;
  listWorkers?: () => Promise<Array<{ id: string; name: string; description?: string; status: string; lastObjective?: string; updatedAt?: string }>>;
  getWorkerStatus?: (workerId: string) => Promise<{ id: string; name: string; description?: string; status: string; lastObjective?: string; updatedAt?: string; createdAt?: string; error?: string } | null>;
  messageWorker?: (workerId: string, message: string) => Promise<{ success: boolean; error?: string }>;
  runStandup?: (includeRecentActivity?: boolean) => Promise<{ workers: Array<{ id: string; name: string; status: string; currentTask?: string; progress?: string; blocker?: string; updatedAt?: string; recentActivity?: string[]; isStale: boolean }>; summary: string }>;
  readWorkerFileById?: (workerId: string, path: string) => Promise<string>;
  findProjectFiles?: (pattern: string) => Promise<Array<{ path: string; size: number; workerId?: string; workerName?: string }>>;
  searchProject?: (query: string, filePattern?: string, caseSensitive?: boolean) => Promise<Array<{ file: string; line: number; content: string; workerId?: string; workerName?: string }>>;

  // Skill operations
  listProjectSkills?: () => Promise<Array<{ name: string; description: string }>>;
  readProjectSkill?: (name: string) => Promise<{ name: string; content: string } | null>;
  writeProjectSkill?: (name: string, content: string) => Promise<void>;
  searchProjectSkills?: (query: string) => Promise<Array<{ name: string; description: string }>>;
}
