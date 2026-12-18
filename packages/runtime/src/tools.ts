/**
 * Tool Definitions for Tool-Based Agent
 *
 * These tools are passed to Claude for tool calling.
 * Claude decides which tool to call based on the current context.
 */

export interface Tool {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

/**
 * All available agent tools.
 * These map directly to Anthropic's tool calling format.
 */
export const AGENT_TOOLS: Tool[] = [
  // ============================================================================
  // Terminal Tools (Local commands only)
  // ============================================================================
  {
    name: 'terminal_run',
    description: `LOCAL MACHINE ONLY - For remote/SSH servers, use ssh_connect + ssh_run instead.

Run a command on THIS LOCAL MACHINE and wait for completion. Returns stdout/stderr when the command finishes.

Use for: local file operations, local scripts, git commands, npm, local dev servers, etc.

TIMEOUT: Default is 60 seconds. For commands that take longer (npm install, builds, docker operations, large file downloads), set a higher timeout (e.g., 120000-300000ms).

If a command times out, it is likely STILL RUNNING. Do NOT re-run it. Instead, use terminal_read to check the session output, or use terminal_open + terminal_write for commands you expect to be long-running.

By default, executes the command and waits for it to complete (deterministic).
Use interactive: true to run in a visible PTY session instead (for user observation).

WARNING: The "ssh" command is blocked. For remote servers, you MUST use ssh_connect + ssh_run tools.`,
    input_schema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The command to run locally',
        },
        timeout: {
          type: 'number',
          description: 'Timeout in milliseconds (default: 60000). Use 120000-300000 for slow commands like npm install, builds, or docker operations.',
        },
        interactive: {
          type: 'boolean',
          description: 'If true, run in a visible PTY terminal session instead of exec. Use for commands where user should see the output in real-time.',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'terminal_open',
    description: `LOCAL MACHINE ONLY - For remote servers, use ssh_connect instead.

Open an interactive terminal session on THIS LOCAL MACHINE. The terminal will be visible in the UI.

IMPORTANT: Before opening a new terminal, check Active Resources for existing idle terminals you can reuse with terminal_write. Only open a new terminal when you genuinely need a separate session (e.g., a dev server running alongside tests).

Use this when:
- You need to start a long-running LOCAL process (dev server, watch mode, etc.)
- You want a persistent LOCAL shell for multiple commands
- You need to monitor ongoing LOCAL output

Always provide a descriptive label (e.g., "Dev Server", "Tests", "Build") so you can identify terminals later.

Returns the sessionId for reference. Terminal output streams to the UI automatically.`,
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Working directory for the terminal (optional, defaults to project root)',
        },
        command: {
          type: 'string',
          description: 'Optional initial command to run after opening',
        },
        label: {
          type: 'string',
          description: 'Optional label for the terminal tab (e.g., "Dev Server", "Tests")',
        },
      },
    },
  },
  {
    name: 'terminal_write',
    description: `Send input to an open terminal session.

Use this to:
- Run commands in the terminal
- Send text input to interactive prompts
- Continue typing in an existing session

The input is sent exactly as provided. Add \\n to execute commands.
If no sessionId provided, uses the most recent terminal for this agent.`,
    input_schema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The terminal session ID (from terminal_open or terminal_list). Optional - defaults to most recent.',
        },
        input: {
          type: 'string',
          description: 'Text to send to the terminal. Use \\n for Enter.',
        },
      },
      required: ['input'],
    },
  },
  {
    name: 'terminal_read',
    description: `Read the current output from a terminal session.

Returns the recent terminal output (up to 100KB). Use this to:
- Check the result of a command you ran
- See error messages or logs
- Verify a process is running correctly

If no sessionId provided, reads from the most recent terminal for this agent.`,
    input_schema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The terminal session ID. If not provided, uses the most recent session.',
        },
        tail: {
          type: 'number',
          description: 'Only return the last N characters (default: 10000)',
        },
      },
    },
  },
  {
    name: 'terminal_key',
    description: `Send a special key or key combination to a terminal session.

Common keys:
- Ctrl+C (interrupt): Stops a running process
- Ctrl+D (EOF): Exits shell or sends end-of-file
- Ctrl+Z (suspend): Suspends a process
- ArrowUp/ArrowDown: Navigate command history
- Tab: Auto-complete
- Escape: Cancel current input

Use this instead of terminal_write for control sequences.
If no sessionId provided, uses the most recent terminal for this agent.`,
    input_schema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The terminal session ID. If not provided, uses the most recent session.',
        },
        key: {
          type: 'string',
          enum: ['Ctrl+C', 'Ctrl+D', 'Ctrl+Z', 'Ctrl+L', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Backspace', 'Delete', 'Home', 'End'],
          description: 'The key or key combination to send',
        },
      },
      required: ['key'],
    },
  },
  {
    name: 'terminal_close',
    description: `Close a terminal session.

Use this when:
- A task is complete and the terminal is no longer needed
- You want to stop a running process and clean up
- You need to free up resources

If no sessionId provided, closes the most recent terminal for this agent.`,
    input_schema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The terminal session ID to close. If not provided, closes the most recent session.',
        },
        force: {
          type: 'boolean',
          description: 'If true, forcefully kills the process (SIGKILL). Default: false (SIGTERM)',
        },
      },
    },
  },
  {
    name: 'terminal_list',
    description: `List all open terminal sessions for this agent.

Returns session IDs, creation times, and current states.
Use this to find session IDs for other terminal commands.`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },

  // ============================================================================
  // SSH Tools (Remote server access)
  // ============================================================================
  {
    name: 'ssh_connect',
    description:
      'REMOTE SERVERS ONLY - Use this when user mentions "server", "remote", hostname, or IP address. Connect to a remote server via SSH using credentials provided in the call args. After connecting, use ssh_run to execute commands on the remote server.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Hostname or IP address',
        },
        username: {
          type: 'string',
          description: 'SSH username (e.g., root, ubuntu)',
        },
        port: {
          type: 'number',
          description: 'SSH port (default: 22)',
        },
      },
      required: ['host', 'username'],
    },
  },
  {
    name: 'ssh_run',
    description:
      'REMOTE SERVERS ONLY - Run a command on the connected remote SSH server. Must call ssh_connect first. Returns command output and exit code. Use this for ALL commands on remote servers - do NOT use terminal_run for remote commands.',
    input_schema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Command to run on the remote server',
        },
        timeout: {
          type: 'number',
          description: 'Timeout in milliseconds (default: 30000)',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'ssh_disconnect',
    description: 'Disconnect from the remote SSH server. Call when done with remote server operations.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },

  // ============================================================================
  // User Interaction Tools
  // ============================================================================
  {
    name: 'ask_user',
    description:
      'Ask the user ONE focused clarifying question and wait for their reply. Use when: you encounter a CAPTCHA (immediately!), need login credentials, the task is genuinely ambiguous in a way that branches the work, or the next action is irreversible without user confirmation. ALWAYS provide `options` when you can enumerate the plausible answers — clickable options the user can pick in 2 seconds beat open-ended questions they have to type. ONE question per call; never stack multiple questions in `question` text. When you have multiple consequential uncertainties, pass them ALL via the structured `questions` array on a single `ask_user` call (one question per array entry, with `options` when the choice is enumerable) — the chat renders these as a one-at-a-time wizard. Do NOT concatenate multiple questions into the prose `question` field.',
    input_schema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The single focused question to ask. Do not enumerate sub-questions here — call ask_user once per question and stack assumptions for the rest.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Suggested replies, rendered as clickable buttons in chat. Provide 2-5 options whenever you can enumerate the plausible answers. The user can still type a custom reply.',
        },
        reason: {
          type: 'string',
          description:
            'Optional context paragraph rendered below the question (e.g., "CAPTCHA detected", "Need login credentials", or a one-line "why I am asking"). Keep it short.',
        },
        questions: {
          type: 'array',
          description: 'Structured batch of multiple questions rendered as a one-at-a-time wizard. Use instead of concatenating sub-questions into `question`. Max 6 entries.',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            required: ['text'],
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 64, description: 'Optional stable id; generated if absent.' },
              text: { type: 'string', minLength: 1, maxLength: 500, description: 'The question text.' },
              options: {
                type: 'array',
                items: { type: 'string', minLength: 1, maxLength: 120 },
                maxItems: 8,
                description: 'Clickable pill options for this question.',
              },
              multiSelect: { type: 'boolean', description: 'Allow selecting multiple options.' },
            },
          },
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'task_complete',
    description:
      'Mark the current task as complete. Only use when you have VERIFIED the task is done. Do not use for conversational messages.',
    input_schema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: 'Brief summary of what was accomplished',
        },
      },
      required: ['summary'],
    },
  },
  {
    name: 'stop_chat',
    description:
      'Stop chatting immediately and yield control. Use this when you have handed off work to another process (e.g. Claude Code CLI) and should stop talking. This pauses your loop without marking the task as complete — you can be resumed later. Call this IMMEDIATELY after launching a subprocess that will handle the rest of the work.',
    input_schema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Brief reason for stopping (e.g. "Handed off to Claude Code")',
        },
      },
      required: ['reason'],
    },
  },
  {
    name: 'job_status',
    description: `Update the status of a job based on assessment of work progress.

By default acts on YOUR CURRENT job. Pass \`job_id\` to act on another agent's job (e.g. when reviewing or coordinating cross-agent work). Don't end another agent's job unprompted — only when explicitly asked, or when reviewing finished work.

Use this to signal to the user how the job is going:
- "completed" — the assigned work is finished successfully
- "needs_help" — you're stuck, encountered errors, or need user input to proceed
- "idle" — you have nothing left to do and are not waiting on any subprocess

Call this for your own job ONLY when your work is truly complete or you need help. Do NOT call this when delegating to a subprocess via stop_chat — the job is still actively being worked on.`,
    input_schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['completed', 'needs_help', 'idle'],
          description: 'The new job status',
        },
        summary: {
          type: 'string',
          description: 'Brief explanation visible to the user',
        },
        job_id: {
          type: 'string',
          description: 'Optional. When omitted, acts on YOUR current job. When provided, acts on the specified job — use task_list to discover other jobs by their associated tasks, or pass a job_id you were given.',
        },
      },
      required: ['status', 'summary'],
    },
  },
  {
    name: 'ask_choice',
    description: `Present a question with multiple choice options to the user. The user will see clickable buttons for each option.

Use this for:
- Confirming plans before proceeding ("Does this plan look good?")
- Deciding between approaches ("Which option do you prefer?")
- Getting approval before major actions ("Should I proceed with X?")
- Clarifying requirements ("What type of X do you need?")

The user can click one of the options OR type a custom response.
Returns the selected option text (or custom text if they typed something).`,
    input_schema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The question to ask the user',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of option strings (2-6 options). Each becomes a clickable button.',
        },
        context: {
          type: 'string',
          description: 'Optional additional context to show above the question (e.g., a plan summary, current status)',
        },
        allowCustom: {
          type: 'boolean',
          description: 'If true (default), user can type a custom response instead of clicking an option',
        },
      },
      required: ['question', 'options'],
    },
  },

  // ============================================================================
  // Login & Authentication Tools
  // ============================================================================
  {
    name: 'detect_login_form',
    description:
      'Analyze the current page to detect if there is a login form. Call this when you see a page that might require authentication. Returns information about detected form fields and whether the page appears to be a legitimate login page.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'detect_bot_challenge',
    description:
      'Check if the current page shows a CAPTCHA, bot challenge (Cloudflare, hCaptcha), or requires human verification. Use this when you suspect you might be blocked. If detected, use ask_user to request human help.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'wait_for_mfa',
    description:
      'Detected MFA/2FA requirement. Pause and wait for user to complete multi-factor authentication. The agent will show a prompt to the user explaining what type of verification is needed.',
    input_schema: {
      type: 'object',
      properties: {
        mfaType: {
          type: 'string',
          enum: ['totp', 'sms', 'push', 'email', 'hardware_key', 'unknown'],
          description: 'The type of MFA detected',
        },
        instructions: {
          type: 'string',
          description: 'Instructions for the user (e.g., "Enter the code from your authenticator app")',
        },
      },
      required: ['mfaType'],
    },
  },
  {
    name: 'initiate_oauth',
    description:
      'Click an OAuth/SSO login button (Google, GitHub, Microsoft, etc.) and wait for user to complete authentication. Use this for "Sign in with Google" type buttons. The agent will pause while the user completes the OAuth flow.',
    input_schema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: ['google', 'github', 'microsoft', 'apple', 'facebook', 'twitter', 'linkedin', 'custom'],
          description: 'The OAuth provider',
        },
        buttonX: {
          type: 'number',
          description: 'X coordinate of the OAuth button to click',
        },
        buttonY: {
          type: 'number',
          description: 'Y coordinate of the OAuth button to click',
        },
      },
      required: ['provider', 'buttonX', 'buttonY'],
    },
  },
  {
    name: 'check_session',
    description:
      'Check if there is an existing valid session for the current site. Use this before attempting login to avoid unnecessary authentication. Returns session status and any user info visible on the page.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },

  // ============================================================================
  // Self-Configuration Tools
  // ============================================================================
  {
    name: 'update_config',
    description: `Update agent configuration settings. Use this to configure monitoring and trigger behavior.

MONITORING SETTINGS:
Configure periodic monitoring to automatically check terminal output at regular intervals.
- interval: Number or null to disable. Minimum 5 seconds.
- unit: "seconds", "minutes", or "hours" (default: "minutes")

Interval guidelines:
- Fast-changing (games, live data): 5-15 seconds
- Medium-changing (builds, downloads): 30-60 seconds
- Slow-changing (deployments, long processes): 2-5 minutes
- Background/idle monitoring: 5-10 minutes

TRIGGER SETTINGS:
Configure how the agent responds to events.
- shortSilenceMs: Short silence threshold for voice (default: 500ms)
- longSilenceMs: Long silence threshold for voice (default: 1500ms)
- screenChangeThreshold: % screen change to trigger (default: 5)
- debounceMs: Debounce window for batching (default: 300ms)

Examples:
- Start monitoring: { monitoring: { interval: 30, unit: "seconds" } }
- Stop monitoring: { monitoring: { interval: null } }
- Adjust triggers: { triggers: { screenChangeThreshold: 10, debounceMs: 500 } }`,
    input_schema: {
      type: 'object',
      properties: {
        monitoring: {
          type: 'object',
          description: 'Periodic monitoring configuration',
          properties: {
            interval: {
              type: ['number', 'null'],
              description: 'Interval between checks. Use null to disable.',
            },
            unit: {
              type: 'string',
              enum: ['seconds', 'minutes', 'hours'],
              description: 'Time unit for the interval.',
            },
            reason: {
              type: 'string',
              description: 'Why this configuration was chosen.',
            },
          },
        },
        triggers: {
          type: 'object',
          description: 'Event trigger configuration',
          properties: {
            shortSilenceMs: {
              type: 'number',
              description: 'Short silence threshold (ms)',
            },
            longSilenceMs: {
              type: 'number',
              description: 'Long silence threshold (ms)',
            },
            screenChangeThreshold: {
              type: 'number',
              description: 'Screen change % to trigger (0-100)',
            },
            debounceMs: {
              type: 'number',
              description: 'Debounce window (ms)',
            },
          },
        },
      },
    },
  },

  // ============================================================================
  // Memory Tools
  // ============================================================================
  {
    name: 'remember',
    description: `Save important ACTIONABLE information to worker context for future runs. Use when:
- User provides paths/locations ("codebase is at X", "config is at Y") -> facts
- User corrects you ("no, don't do that", "use X instead") -> corrections
- You discover a procedure that works well for a specific task -> procedures
- User shares technical preferences (coding style, tools, APIs to use) -> facts

DO NOT remember:
- Casual conversation, greetings, or small talk
- Obvious things ("user is friendly", "user says hi")
- Information that doesn't change how you should complete tasks

Only remember things that would help you do a BETTER job on future tasks. If it wouldn't change your behavior, don't store it.`,
    input_schema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['corrections', 'procedures', 'facts'],
          description: 'Which section: corrections (mistakes to avoid), procedures (steps that work), facts (important info like paths, URLs, configurations)',
        },
        content: {
          type: 'string',
          description: 'What to remember (be concise but specific)',
        },
        critical: {
          type: 'boolean',
          description: 'If true, mark as critical - will always be included in future prompts',
        },
      },
      required: ['section', 'content'],
    },
  },
  {
    name: 'forget',
    description: `Remove something from worker context. Use when user says something like "forget that", "that rule no longer applies", or "remove that from context".`,
    input_schema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'The memory content to remove (partial match is fine)',
        },
        reason: {
          type: 'string',
          description: 'Why this should be forgotten',
        },
      },
      required: ['content'],
    },
  },

  // ============================================================================
  // Task Management Tools
  // ============================================================================
  {
    name: 'add_task',
    description: `Add a task to your persistent todo list (todo.md). Use when:
- You need to track work items for later
- A group chat message assigns you a task you can't do right now
- You want to break down a complex task into steps
- You discover something that needs to be done`,
    input_schema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'The task description (concise but clear)',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'complete_task',
    description: `Mark a task as complete in your todo list. Moves the task from Current to Done.`,
    input_schema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'The task text to mark as complete (partial match is fine)',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'list_tasks',
    description: `Read your current todo list to see pending and completed tasks.`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },

  // ============================================================================
  // Project Task Tools (Database-backed, shared with team)
  // ============================================================================
  {
    name: 'task_get',
    description: `Get detailed information about a specific task by its ID. Returns the task's title, description, status, comments, assignment info, and other metadata. Use when you need full context about a task before working on it or reporting on it.`,
    input_schema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'The ID of the task to retrieve. Use task_list to find IDs.',
        },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'task_status',
    description: `Change the status of a project task. This tool can ONLY change task status — it cannot modify the task title, description, or any other field.

Use when:
- You've completed the work on a task and the PR is up — mark it 'done'
- A task needs to be moved to a different status (e.g. 'pending' → 'in_progress')

To post progress notes or findings, use task_comment instead.

Valid statuses: pending, planned, in_progress, done, cancelled. (The later
lifecycle stages — reviewed, merged, and deployed — are set automatically by
RunHQ when the PR is approved, merged, and deployed; do not set them by hand.)`,
    input_schema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'The ID of the task to change status on. Use task_list to find IDs.',
        },
        status: {
          type: 'string',
          enum: ['pending', 'planned', 'in_progress', 'done', 'cancelled'],
          description: 'The new status for the task',
        },
      },
      required: ['task_id', 'status'],
    },
  },
  {
    name: 'task_comment',
    description: `Add a comment to a project task. Use to:
- Report progress or status updates
- Note concerns, blockers, or questions
- Document findings or decisions
- Communicate completion details`,
    input_schema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'The ID of the task to comment on. Use task_list to find IDs.',
        },
        comment: {
          type: 'string',
          description: 'The comment text',
        },
      },
      required: ['task_id', 'comment'],
    },
  },
  {
    name: 'task_list',
    description: `List project tasks assigned to you or in your project. Shows task IDs, titles, statuses, and descriptions. Use to find task IDs for task_status and task_comment.`,
    input_schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged', 'deployed', 'cancelled'],
          description: "Optional filter by status ('deployed' matches any environment). If omitted, shows all open tasks (excludes deployed and cancelled).",
        },
      },
    },
  },

  // ============================================================================
  // File Tools (Worker Server)
  // ============================================================================
  {
    name: 'write_file',
    description: `Write content to a file in the worker server. Use for:
- Creating todo.md to track task progress
- Creating plan.md to outline your approach
- Saving notes, data, or results
- Any file you need for this worker

Files are stored in the worker's server folder within the project.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to worker server (e.g., "todo.md", "notes/ideas.txt", "downloads/data.json")',
        },
        content: {
          type: 'string',
          description: 'Content to write to the file',
        },
        append: {
          type: 'boolean',
          description: 'If true, append to file instead of overwriting (default: false)',
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'read_file',
    description: `Read content from a file in the worker server.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to worker server',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_files',
    description: `List files in the worker server or a subdirectory.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Subdirectory path (optional, defaults to root of worker server)',
        },
      },
    },
  },
  {
    name: 'delete_file',
    description: `Delete a file from the worker server.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to worker server',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'find_files',
    description: `Find files by glob pattern in your server or project folder. Use this to discover files without knowing exact names.

Examples:
- "*.md" - all markdown files in current directory
- "**/*.json" - all JSON files recursively
- "notes/**/*" - all files in notes folder
- "**/*auth*" - files containing "auth" in the name`,
    input_schema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern to match files (e.g., "**/*.md", "**/test*")',
        },
        scope: {
          type: 'string',
          enum: ['server', 'project'],
          description: 'Where to search: "server" (your folder) or "project" (shared project folder). Defaults to server.',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'search_files',
    description: `Search for text or regex pattern inside files. Returns matching lines with context. Use this to find specific content across your documents.

Examples:
- Search for "TODO" in all files
- Search for a function name or variable
- Find all mentions of a topic across notes`,
    input_schema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Text or regex pattern to search for',
        },
        glob: {
          type: 'string',
          description: 'Optional file pattern to limit search (e.g., "*.md" for markdown only)',
        },
        scope: {
          type: 'string',
          enum: ['server', 'project'],
          description: 'Where to search: "server" (your folder) or "project" (shared project folder). Defaults to server.',
        },
        context_lines: {
          type: 'number',
          description: 'Number of lines to show before/after each match (default: 2)',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'read_project_file',
    description: `Read a file from the project root folder. Use this to understand the bigger picture, read plan.md, todo.md, or other shared project files created by the Operator.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to project root (e.g., "plan.md", "todo.md", "docs/overview.md")',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_project_files',
    description: `List files in the project root folder or a subdirectory. Use this to see what shared resources are available.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Subdirectory path (optional, defaults to project root)',
        },
      },
    },
  },
  {
    name: 'write_project_file',
    description: `[OPERATOR ONLY] Write/create a file in the project root folder. Use this to create plan.md, todo.md, and other shared project documents.

IMPORTANT: Use this tool to create:
- plan.md - Strategic project overview (goal, phases, decisions)
- todo.md - Task list with worker assignments
- Any other shared project documentation

This overwrites existing files. Use append_to_project_file to add content without overwriting.`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to project root (e.g., "plan.md", "todo.md")',
        },
        content: {
          type: 'string',
          description: 'Content to write to the file',
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'append_to_project_file',
    description: `Append content to a file in the project root folder. Use this to add notes to the shared todo.md's "Worker Notes" section.

Use this to communicate with the team:
- Add status updates
- Ask questions for Operator
- Report blockers or discoveries
- Announce task completions

Format your notes: "- [@Your-Name timestamp]: Your message"`,
    input_schema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to project root (e.g., "todo.md")',
        },
        content: {
          type: 'string',
          description: 'Content to append to the file',
        },
      },
      required: ['path', 'content'],
    },
  },

  // ============================================================================
  // Operator Tools (Operator only)
  // ============================================================================
  {
    name: 'propose_workers',
    description: `[OPERATOR ONLY] Propose a list of workers for user approval before creating them. The user will see a multi-select interface where they can choose which workers to create.

Use this BEFORE spawning workers to get user buy-in:
- Present a list of proposed workers with names, job titles, and descriptions
- User can select/deselect individual workers
- Only selected workers will be created

This is the preferred way to create workers - it gives users control over resource allocation.

Returns an array of selected workers to spawn.`,
    input_schema: {
      type: 'object',
      properties: {
        workers: {
          type: 'array',
          description: 'Array of proposed workers',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                description: 'Worker codename in Verb Animal format (e.g., "Running Cheetah", "Jumping Dolphin")',
              },
              jobTitle: {
                type: 'string',
                description: 'Professional job title (e.g., "Market Research Analyst")',
              },
              description: {
                type: 'string',
                description: 'Brief description of what this worker will do',
              },
              instructions: {
                type: 'string',
                description: 'Full instructions for the worker (used when spawning)',
              },
            },
            required: ['name', 'jobTitle', 'description', 'instructions'],
          },
        },
        context: {
          type: 'string',
          description: 'Optional context explaining why these workers are needed',
        },
      },
      required: ['workers'],
    },
  },
  {
    name: 'find_project_files',
    description: `[OPERATOR ONLY] Find files across the entire project by glob pattern.

Searches the project root AND all worker servers. Use this to discover what files exist.

Examples:
- find_project_files({ pattern: "**/*.md" }) - Find all markdown files
- find_project_files({ pattern: "**/research*.md" }) - Find all research files
- find_project_files({ pattern: "**/report.md" }) - Find report.md in any worker folder`,
    input_schema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern to match files (e.g., "**/*.md", "**/research*.txt")',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'search_project',
    description: `[OPERATOR ONLY] Search for text/patterns across all project files.

Searches the project root AND all worker servers. Like grep but for the whole project.

Examples:
- search_project({ query: "competitor pricing" }) - Find mentions of competitor pricing
- search_project({ query: "TODO", filePattern: "**/*.md" }) - Find TODOs in markdown files
- search_project({ query: "error|failed", caseSensitive: false }) - Find errors (regex)`,
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Text or regex pattern to search for',
        },
        filePattern: {
          type: 'string',
          description: 'Optional glob pattern to filter which files to search (default: all files)',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Whether search is case-sensitive (default: false)',
        },
      },
      required: ['query'],
    },
  },

  // -------------------------------------------------------------------------
  // Graph mutation tool — available when running inside a workflow context.
  // Mutations operate on the per-job workflow definition so the master agent
  // definition stays untouched.  The engine re-reads the live definition each
  // step, so newly-added nodes/edges become reachable immediately.
  // -------------------------------------------------------------------------

  {
    name: 'modify_workflow',
    description:
      "Modify the running job's workflow graph as an atomic batch. Use this when the existing graph cannot reach the main objective: add nodes/edges to extend, update/delete to revise. Destructive batches (update_node / delete_node / delete_edge) require a two-call flow: (1) submit the batch without a pendingApprovalToken — the user is shown the diff and replies in chat; you receive { awaitingDecision: true, userReply, pendingApprovalToken } back. (2) Read userReply. If you judge it as approval, re-submit the SAME `ops` array AND the SAME `thenTakeEdgeId` with `pendingApprovalToken` set to the returned token. The server hashes the approved scope (ops + thenTakeEdgeId) when issuing the token — any change to either between the two calls invalidates the token. If you judge the userReply as rejection, simply don't re-call; the run continues without the modification. On a successful apply, the response includes a `topology` field showing the current node + outgoing edges in the post-apply graph; trust that over the static workflow_topology block in the system prompt for any subsequent reasoning. The graph mutation is scoped to this job's forked workflow only; the master agent workflow is never touched. New nodes/edges are stamped with addedBy='agent' so the human reviewer can tell them apart.",
    input_schema: {
      type: 'object' as const,
      properties: {
        ops: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            oneOf: [
              {
                properties: {
                  kind: { const: 'add_node' },
                  localRef: { type: 'string', description: 'Optional short name to reference this node from later ops in the same batch (e.g. "@my_node" as an edge source/target).' },
                  node: {
                    type: 'object',
                    required: ['type', 'data'],
                    properties: {
                      type: { type: 'string', enum: ['terminal', 'http', 'file', 'chat', 'trigger', 'end'], description: 'Node type. Required `data` fields per type: `terminal` { command: string, instructions?: string }; `http` { method: string, url: string, body?: any, headers?: object, instructions?: string }; `file` { op: "read"|"write"|"append", path: string, content?: string, instructions?: string }; `chat` { instructions: string (REQUIRED, 1-8000 chars), label?: string } — chat node MUST have non-empty instructions; `trigger` { kind: "job-started"|"cron"|"webhook", schedule?: string, secretToken?: string }; `end` { label?: string }. SECRETS: never inline a token/password/key. Reference a project Secret Variable by NAME as `{{secret.NAME}}` inside the http url/headers/body, the terminal command, or a file path/content — e.g. set the http header `Authorization: "Bearer {{secret.GH_TOKEN}}"`. Secret NAMEs MUST match [A-Z_][A-Z0-9_]* (UPPER_SNAKE_CASE). REUSE an existing secret name when one is disclosed to you (e.g. in an <environment_context> block) and it is the same credential — a near-miss invented name (WP_USER when WP_USERNAME exists) fails the run on an unresolved secret; successful applies return `secretWarnings` listing referenced names that do not exist. There is no node-level `credentials` array, no `auth` field, and no `pendingCredentialFields`. When you reference a secret the user has not provided, TELL THE USER in chat to add a Secret Variable with that NAME in Project Settings (or the node’s Secret Variables panel) — then build the node referencing `{{secret.NAME}}`; do not stall or ask for the raw value in chat.' },
                      position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
                      data: { type: 'object', description: 'Node config; required keys depend on type (see `type` description above). Reference secrets inline as `{{secret.NAME}}` — never inline raw token/password values.' },
                    },
                  },
                },
                required: ['kind', 'node'],
              },
              {
                properties: {
                  kind: { const: 'add_edge' },
                  localRef: { type: 'string' },
                  edge: {
                    type: 'object',
                    required: ['source', 'target'],
                    properties: {
                      source: { type: 'string', description: 'Existing node id, or "@localRef" of a node added in this batch.' },
                      target: { type: 'string' },
                      data: { type: 'object', properties: { description: { type: 'string' }, isDefault: { type: 'boolean' } } },
                    },
                  },
                },
                required: ['kind', 'edge'],
              },
              { properties: { kind: { const: 'update_node' }, nodeId: { type: 'string' }, patch: { type: 'object', description: 'Fields to merge into the existing node.data. CANONICAL SHAPE is flat: { kind: "cron", schedule: "0 9 * * *" } — NOT wrapped as { data: { kind: ... } }. Wrapped shape is auto-unwrapped for backward compat but emits a warning. The patched fields replace any same-named existing field; other fields are preserved.' } }, required: ['kind', 'nodeId', 'patch'] },
              { properties: { kind: { const: 'delete_node' }, nodeId: { type: 'string' } }, required: ['kind', 'nodeId'] },
              { properties: { kind: { const: 'delete_edge' }, edgeId: { type: 'string' } }, required: ['kind', 'edgeId'] },
            ],
          },
          description: 'Ordered list of graph operations to apply atomically.',
        },
        reason: { type: 'string', description: 'Short rationale, surfaced in the chat confirmation (if destructive) and in the run timeline.' },
        thenTakeEdgeId: { type: 'string', description: 'Optional. After applying, traverse this edge as the next step. Accepts a real edge id or "@localRef" of an edge added in this batch.' },
        pendingApprovalToken: { type: 'string', description: 'Echo back the token from a prior awaitingDecision response to apply a destructive batch. Required to bypass the chat-confirmation gate; the server hashes the approved scope (the SAME `ops` array AND the SAME `thenTakeEdgeId`) when issuing the token, so changing either field between the two calls invalidates it.' },
      },
      required: ['ops', 'reason'],
    },
  },

  // -------------------------------------------------------------------------
  // Read-only workflow inspection tool — the companion to modify_workflow.
  // Returns the full current topology (every node + edge) so the agent can
  // ground a mutation in real node ids instead of guessing. No side effects.
  // Handler is bound server-side (ServerToolExecutor) to the same edit
  // target + WorkflowService as modify_workflow on every surface.
  // -------------------------------------------------------------------------
  {
    name: 'inspect_workflow',
    description:
      'Read the current workflow graph: every node (id, type, label) and every edge. Call this BEFORE modify_workflow whenever you need a node id or are unsure of the current shape. Read-only — no side effects, safe to call anytime.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },

];

/**
 * Support-intake tools for the public feedback-widget chat (widget-chat
 * design §5). DELIBERATELY a separate export — NOT part of AGENT_TOOLS.
 * `filterToolsByCategories` includes uncategorized tools and unlisted
 * categories by default, so registering these universally would leak them
 * into every normal agent. Only the widget-chat loop (which builds its tool
 * list from this export through a hard NAME allowlist) ever sends them.
 */
/**
 * The two facts every wording of `propose_ticket` states — how the card
 * appears, and the result protocol its caller must handle. One sentence each,
 * shared by every audience's description (the widget's staff variant too).
 */
export const PROPOSE_TICKET_CARD =
  'It PAUSES the conversation and shows the visitor a confirmation card with your drafted title and description (both editable by them).';
export const PROPOSE_TICKET_RESULT =
  "The tool result arrives when the visitor acts: { created: true, ticketId } when they confirm (possibly edited), { dismissed: true } when they dismiss, or { status: 'no_action_yet' } if they keep chatting instead — react naturally in every case.";

export const SUPPORT_TOOLS: Tool[] = [
  {
    name: 'search_tickets',
    description:
      "Search this project's existing support tickets before proposing a new one. Deflection is your FIRST duty — if a likely match exists, offer it to the visitor conversationally instead of creating a duplicate. Returns up to 10 matching tickets (id, title, status, vote count); matched tickets are also shown to the visitor as link cards they can open and vote on.",
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Key terms from the visitor\'s issue (e.g. "login loop after password reset").',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'propose_ticket',
    description:
      `Propose a support ticket drafted from this conversation. ${PROPOSE_TICKET_CARD} ${PROPOSE_TICKET_RESULT} Only call this once you have enough detail for an actionable ticket, and only after checking search_tickets for duplicates.`,
    input_schema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short, specific ticket title.',
        },
        description: {
          type: 'string',
          description: 'Complete, well-structured description: what happened, expected behavior, reproduction steps, relevant context.',
        },
      },
      required: ['title', 'description'],
    },
  },
  // NOTE: assignment is no longer a chat-agent capability. Whether a created
  // ticket starts a coding agent is decided server-side by the BE (identity +
  // injection guard + agent picker), so the widget-chat agent only searches and
  // proposes — it never self-assigns. (Removing this tool also keeps the
  // injection-guard gate authoritative on the chat path.)
];

/**
 * Get tool by name
 */
export function getTool(name: string): Tool | undefined {
  return AGENT_TOOLS.find((t) => t.name === name);
}

/**
 * Get the category for a tool name
 */
export function getToolCategory(toolName: string): string | undefined {
  for (const [category, tools] of Object.entries(TOOL_CATEGORIES)) {
    if ((tools as readonly string[]).includes(toolName)) {
      return category;
    }
  }
  return undefined;
}

/**
 * Filter tools by enabled categories
 * @param enabledCategories Object with category names as keys and boolean values
 *                          If null/undefined, all categories are enabled
 */
export function filterToolsByCategories(
  enabledCategories: Record<string, boolean> | null | undefined
): Tool[] {
  // If no filter specified, return all tools
  if (!enabledCategories) {
    return [...AGENT_TOOLS];
  }

  return AGENT_TOOLS.filter((tool) => {
    const category = getToolCategory(tool.name);
    // If tool has no category, include it by default
    if (!category) return true;
    // If category not specified in filter, default to enabled
    if (!(category in enabledCategories)) return true;
    // Otherwise use the filter value
    return enabledCategories[category];
  });
}

/**
 * Tool names grouped by category
 */
export const TOOL_CATEGORIES = {
  terminal: ['terminal_run', 'terminal_open', 'terminal_write', 'terminal_read', 'terminal_key', 'terminal_close', 'terminal_list'],
  ssh: ['ssh_connect', 'ssh_run', 'ssh_disconnect'],
  user: ['ask_user', 'ask_choice', 'task_complete', 'stop_chat', 'job_status'],
  login: [],
  monitoring: [],
  configuration: ['update_config'],
  memory: ['remember', 'forget', 'add_task', 'complete_task', 'list_tasks'],
  tasks: ['task_get', 'task_status', 'task_comment', 'task_list'],
  files: ['write_file', 'read_file', 'list_files', 'delete_file', 'find_files', 'search_files'],
  project: ['read_project_file', 'list_project_files', 'write_project_file', 'append_to_project_file'],
  operator: ['propose_workers', 'find_project_files', 'search_project'],
  graph: ['modify_workflow', 'inspect_workflow'],
  support: ['search_tickets', 'propose_ticket'],
} as const;
