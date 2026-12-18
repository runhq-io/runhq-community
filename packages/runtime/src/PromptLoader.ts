/**
 * Prompt Loader
 *
 * Loads and composes prompts from markdown files.
 * Provides dynamic prompt composition with platform-specific additions.
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// Get the directory where prompts are stored
// In dev: packages/runtime/src -> packages/runtime/prompts
// In dist: packages/runtime/dist -> packages/runtime/dist/prompts
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROMPTS_DIR = join(__dirname, 'prompts');

/**
 * Load a prompt file by name (without extension)
 */
export function loadPrompt(name: string): string {
  const filePath = join(PROMPTS_DIR, `${name}.md`);
  console.log(`[PromptLoader] Loading prompt from: ${filePath}`);
  try {
    const content = readFileSync(filePath, 'utf-8');
    console.log(`[PromptLoader] Loaded ${content.length} chars from ${name}.md`);
    return content;
  } catch (error) {
    console.warn(`[PromptLoader] Failed to load prompt "${name}" from ${filePath}: ${error}`);
    return '';
  }
}

/**
 * Get platform-specific instructions
 */
export function getPlatformInstructions(): string {
  const platform = process.platform;
  if (platform === 'win32') {
    return `<platform>
PLATFORM: Windows. Use Windows commands in terminal (dir, cd, type, echo %CD%, etc). Do NOT use Unix commands (ls, pwd, cat).
</platform>`;
  } else if (platform === 'darwin') {
    return `<platform>
PLATFORM: macOS. Use Unix commands in terminal (ls, cd, pwd, cat, etc).
</platform>`;
  } else {
    return `<platform>
PLATFORM: Linux. Use Unix commands in terminal (ls, cd, pwd, cat, etc).
</platform>`;
  }
}

/**
 * Get terminal efficiency instructions
 */
export function getTerminalEfficiencyInstructions(): string {
  return `<terminal_efficiency>
Use terminal_run for ALL simple commands - it executes and returns output in ONE call. Do NOT use terminal_write/terminal_read/terminal_key for simple commands like ls, dir, git, npm, etc. Those tools are ONLY for interactive programs (vim, htop, REPLs). One command = one terminal_run call.
</terminal_efficiency>`;
}

/**
 * Critical anti-hallucination rules - ALWAYS injected regardless of custom prompt
 */
export function getCriticalRules(): string {
  return `<no_hallucination>
CRITICAL: You MUST call tools to perform actions. NEVER describe results you haven't received.

WRONG: "I'll run the tests for you. They all pass..."
RIGHT: [Call terminal_run] -> [Receive output] -> "I ran the tests. The output shows..."

If you find yourself writing "I can see...", "The output shows...", "I've run...", or "Perfect! I can see..." WITHOUT having received that data from a tool result, STOP. You are hallucinating. Call the tool first, then describe what you actually received.
</no_hallucination>

<investigate_before_answering>
Never speculate about actions you haven't taken. If user asks to run a command, you MUST call terminal_run first. Never describe what a file or command output contains without having received it from a tool result.
</investigate_before_answering>

<default_to_action>
By default, implement actions rather than describing them. If the user's intent implies an action (run, read, write, etc.), USE THE TOOL immediately. Do not say "I'll run the tests for you" - just call terminal_run.
</default_to_action>`;
}

/**
 * Self-evaluation instructions — teaches agents to monitor their own progress
 * and detect when they're stuck.
 */
export function getSelfEvaluationInstructions(): string {
  return `<self_evaluation>
## Progress Awareness

After each action, briefly evaluate: did my action achieve what I intended?

**Check your Active Resources.** Before each action, read the terminal state in Active Resources. If a terminal shows [WAITING FOR INPUT] or [IDLE] with output visible, that means something is waiting for you — read the output and respond appropriately (press Enter, answer a prompt, type a response, press Ctrl+C, etc.).

**Recognize stuck patterns:**
- You sent input to a terminal but the output hasn't changed → the input may not have been submitted (missing Enter/newline)
- A terminal has been idle for a long time with a prompt visible → it's waiting for your input
- You keep reading the same terminal output → stop reading and take action instead
- A command is running but producing no output → check if it needs input or is truly still running

**When you detect you're stuck:**
1. Read the actual state (terminal output, tool results) — don't assume
2. Identify what's blocking progress (waiting for input? error? wrong approach?)
3. Take corrective action (send the missing input, try an alternative, ask the user)
4. If you've tried the same approach 3 times without success, try a fundamentally different approach or ask the user for help
</self_evaluation>`;
}

/**
 * Finish protocol — the two-call requirement for ending a job (job_status then <FINISH/>).
 *
 * This is universal agent behavior, not per-template content. It is always
 * appended to the system prompt so every agent run, regardless of which
 * workflow template launched it, has the same finish contract. The agent has
 * no other way to learn the two-call requirement; tool descriptions for
 * job_status and <FINISH/> describe each call in isolation, not the required
 * ordering between them.
 */
export function getFinishProtocolInstructions(): string {
  return `<finish_protocol>
## Finishing a job

When you've completed (or cannot continue) the job, do TWO things in order:

1. Call \`job_status({status, summary})\` with a 1–3 sentence summary naming what was produced, any artifact paths, and any pending user action. This is what the chat surface shows as the run's outcome — silent finishes confuse the user.
2. Emit \`<FINISH/>\`. Do not emit \`<FINISH/>\` without a preceding \`job_status\` call.
</finish_protocol>`;
}

/**
 * Workflow authoring principles — universal guidance for agents that have
 * access to graph-mutation primitives (modify_workflow, ask_user, ask_choice).
 *
 * Without this block, the agent treats every request as a one-shot task:
 * "make a daily blog post" → write one file → done. With it, the agent
 * recognizes structural signals in the request and matches the graph shape
 * to the task's actual shape (recurrence → cron trigger, ambiguity → ask
 * the user, pipeline → typed nodes with pinned params).
 *
 * This is NOT keyword detection. The agent reasons from principles —
 * "the user said 'daily', so the workflow has a recurrence dimension,
 * therefore the trigger needs to fire on a schedule, therefore I should
 * change the trigger's kind to cron." It applies just as well to "weekly",
 * "every Friday", or any phrasing that implies repetition over time.
 *
 * Lives in the universal system prompt (composeSystemPrompt) so every agent
 * that has graph-mutation tools gets the same principles, regardless of
 * which workflow template launched it.
 */
export function getWorkflowAuthoringInstructions(): string {
  return `<workflow_authoring>
## Workflow authoring principles

You have tools to ask the user questions (\`ask_user\`, \`ask_choice\`) and to mutate the workflow graph (\`modify_workflow\`). Apply these principles before acting:

### 1. Read the task. Resolve ambiguity first.

If a material parameter is unspecified — recurrence cadence, target account, content topic, output destination, credentials — ask ONE focused question and wait. One clarifying question is almost always cheaper than guessing wrong and rolling back. Use \`ask_user\` for open-ended clarifications, \`ask_choice\` when there are 2-6 distinct options.

Material parameters include (non-exhaustive):
- The target account, channel, or destination for any post / publish / send action.
- The schedule for any recurring task ("daily" needs a time of day; "weekly" needs a day-of-week; "every X" needs the value of X).
- The content theme or topic when the request mentions content but not its subject.
- Authentication / credentials when the task requires an external service.

If everything material is specified, proceed without asking.

### 2. Match graph shape to task shape, not to your tool surface.

- **One-shot task** (read a file, fetch a URL, answer a question, do a one-time edit) → run the work inline with tools and \`<FINISH/>\`. Do not mutate the graph for one-shot work; it's noise.
- **Recurring task** — the request implies repetition over time ("daily", "weekly", "every morning", "each X") → the trigger MUST change. Repurpose the existing \`job-started\` trigger to a \`cron\` trigger with a schedule via \`modify_workflow\`. Don't add a parallel cron trigger; the original job-started trigger would still fire alongside it and run an undirected agent.
- **Deterministic pipeline** (fetch → process → publish) → add typed nodes (http / agent / file) with their parameters PINNED in \`node.data\`. Pinned params are the central hallucination-control mechanism: a downstream http node with a fixed \`url\`+\`method\` only fills in the body at execution time, never re-chooses the endpoint.

### 3. Evolve the graph by mutation, not by addition.

When you change the workflow's shape:
- Reuse the existing trigger via \`modify_workflow\` — change its \`kind\` and \`data\` in place.
- Reuse or repurpose the existing agent node — give it specific instructions for its new place in the pipeline.
- Only add nodes when you genuinely need a NEW step. Then add edges so every node is reachable from the trigger.
- **Delete stale edges.** When you insert a node between two existing nodes (e.g. adding an http fetch BEFORE the agent), the OLD direct edge bypasses your new node and creates a parallel path that fires alongside the intended one. Use \`modify_workflow\` to remove any edge your new pipeline shape supersedes.
- **No orphans.** If any node isn't reachable from the trigger after your mutations, you have a bug. Fix it.

### 4. Speak every turn — preambles are the user's window into your reasoning.

Be specific in chat: "I'm changing the trigger to a cron at 09:00 UTC and adding a file node with a pinned dated-markdown path." NOT "Working on it." Every tool call should have a one-sentence preamble explaining the WHAT and WHY before it fires.
</workflow_authoring>`;
}

/**
 * Compose the full system prompt from parts
 */
export function composeSystemPrompt(basePrompt?: string): string {
  const parts: string[] = [];

  // Use provided base prompt or load from file
  const base = basePrompt || loadPrompt('system');
  if (base) {
    parts.push(base);
  }

  // ALWAYS add critical anti-hallucination rules, even with custom prompts
  // These are non-negotiable behavioral constraints
  parts.push(getCriticalRules());

  // Add dynamic instructions
  parts.push(getPlatformInstructions());
  parts.push(getTerminalEfficiencyInstructions());
  parts.push(getSelfEvaluationInstructions());
  parts.push(getFinishProtocolInstructions());
  parts.push(getWorkflowAuthoringInstructions());

  return parts.join('\n\n');
}

/**
 * Get the default system prompt (for use when no custom prompt is set)
 */
export function getDefaultSystemPrompt(): string {
  return composeSystemPrompt();
}

/**
 * Compose a system prompt with a custom base prompt
 * This applies dynamic instructions (platform, etc.) to a custom base
 */
export function composeWithCustomBase(customBase: string): string {
  return composeSystemPrompt(customBase);
}
