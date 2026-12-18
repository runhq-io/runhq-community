/**
 * The job note: what a job's coder is told on top of its own prompt, whatever kind of job it is (autonomous,
 * interactive, live chat; terminal or chat pane). The job's shell carries it as JOB_NOTE_ENV (server.ts jobShellEnv),
 * and
 *
 *   - a terminal `claude` passes it with --append-system-prompt (JOB_NOTE_CLAUDE_FLAG, jobClaudeLaunchSpec.ts),
 *   - a terminal `codex` as developer_instructions (JOB_NOTE_CODEX_FLAG, templates.ts CODEX_LAUNCH_FLAGS),
 *   - a chat-pane coder the same two ways (JobClaudeSessionService, CodexChatSessionManager).
 *
 * It is one line with no `'` and no newline: codex takes it inside a TOML literal string, and it rides in shell source.
 *
 * What it says is joined from whoever has something to tell the job (services/deployEnvironments/instructions.ts
 * joinJobNotes): its project's deploy environments (`runhq deploy`), and whatever the edition adds (a browser the job
 * may use: EditionJobBrowsers.jobEnv).
 *
 * The variable keeps the name it was introduced under, RUNHQ_BROWSER_NOTE: stored workflow definitions snapshot the
 * launch flags that read it (workflow/migrateBrowserNote.ts), so renaming it would silence every stored launch.
 */
export const JOB_NOTE_ENV = 'RUNHQ_BROWSER_NOTE';

/** Shell source: the claude flag when the job's shell has a note, nothing otherwise. */
export const JOB_NOTE_CLAUDE_FLAG = `\${${JOB_NOTE_ENV}:+--append-system-prompt "$${JOB_NOTE_ENV}"}`;
/** Shell source: the codex config when the job's shell has a note (codex refuses a blank one). */
export const JOB_NOTE_CODEX_FLAG = `\${${JOB_NOTE_ENV}:+-c "developer_instructions='$${JOB_NOTE_ENV}'"}`;
