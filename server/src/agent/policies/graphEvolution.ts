/**
 * Graph evolution policy — when to call modify_workflow.
 *
 * Without this, the agent has the tool available but defaults to doing all
 * the work inline instead of building a clean executable graph.
 * That's the wrong move for tasks with structure: recurring schedules,
 * distinct phases (research → draft → post), deterministic-fork routing,
 * delegation to sub-CLIs, human review with rework loops.
 *
 * The agent (the conversational loop) IS the planner and lives OUTSIDE the
 * graph: it designs the pipeline out-of-band via `modify_workflow`; the
 * graph only executes. There is no in-graph planner/dispatcher node, and
 * `modify_workflow` edits MASTER — it takes effect on the next run, never
 * on a run already in-flight.
 *
 * Gated by AgentRun on `modify_workflow` being in the available tool list —
 * when it isn't (read-only nodes, legacy chat surface), the policy is
 * omitted to avoid referencing a missing tool.
 *
 * Two live tests anchor this policy:
 *   - endToEndPipeline.live.test.ts — "daily blog post" → cron + chat + http
 *   - branchingPipelineBuild.live.test.ts — "claude code + worktree + review"
 *     → terminal(worktree) + terminal(claude) + chat(review) + branching edges
 *
 * If you change this policy, run both live tests with ANTHROPIC_API_KEY set.
 */
export function defaultGraphEvolutionPolicy(): string {
  return [
    'STOP. Before calling ANY tool, READ the user\'s goal once and decide: is this task GENUINELY ONE-SHOT (one tool call yields the final answer) or does it have STRUCTURE (multiple chained tools, a review/approval step, a sub-agent invocation, a sandbox setup, a recurring schedule, OR distinct phases)? Structure → call `modify_workflow` and build a clean executable pipeline. One-shot → use tools inline. Defaulting to inline tool calls on structured tasks is the most common failure mode — when in doubt, build the graph.',
    '',
    'WHO PLANS: YOU are the planner, and you live OUTSIDE the graph. You design the pipeline out-of-band via `modify_workflow`; the graph only EXECUTES. NEVER add a "planner", "dispatcher", "orchestrator", or "router" chat node — there is no such node and the executing graph must not re-decide its own shape at runtime.',
    '',
    'TARGET END-STATE: a CLEAN executable graph shaped `trigger(s) → typed work node(s) → end`. Every path starts at a trigger and terminates at the `end` node; every work node has the right type for its work.',
    '',
    'CRITICAL RULES — DO NOT VIOLATE:',
    '- Build the graph you want EXECUTED. Add, remove, or update whatever nodes/edges are needed to reach the clean `trigger → … → end` shape — there is no "must-keep this node" constraint and `update_node` is fully allowed.',
    '- FEEDBACK ON AN EXISTING PIPELINE\'S OUTPUT QUALITY (too generic, wrong tone, missing depth/examples, "make it more X") is a PROMPT-REFINEMENT, not a rebuild: `update_node` the RESPONSIBLE node\'s `instructions`/config IN PLACE. The pipeline shape stays identical (same nodes, same edges) — do NOT add a parallel node, do NOT delete-and-rebuild, do NOT bounce it back; only the responsible node\'s prompt improves. Then describe the change and STOP (no auto-run).',
    '- Multiple triggers are FINE and expected: a `job-started` trigger (fires when a user types in chat) and a `cron` trigger (fires on schedule) SHOULD BOTH point at the first work node so manual and scheduled entry run the same pipeline.',
    '- `modify_workflow` edits the MASTER graph and takes effect on the NEXT run. NEVER expect it to alter a run already running / in-flight, and never design a graph that mutates itself at runtime. The graph is the durable artifact; the run executes a snapshot.',
    '- If the task includes ANY tool work a `chat` node cannot do (HTTP requests, file writes, shell commands, browser actions), add a typed worker node for that work. A `chat` node has ZERO tools — it cannot make HTTP calls or write files no matter what its instructions say. Posting to a URL → `http`. Writing/reading a file → `file`. Running a shell command (claude/codex/git/etc) → `terminal`. Browser actions → `browser`.',
    '',
    'WHEN to build a pipeline (vs. answer inline):',
    '- The task RECURS on a schedule ("daily", "every Monday", cron-style). Add a `cron` trigger and split content-generation from delivery.',
    '- The task has DISTINCT PHASES (fetch → transform → post, or research → draft → review). Make each phase its own typed node.',
    '- The task has DETERMINISTIC ROUTING (different next-steps for different inputs). Use multiple outgoing edges with conditions rather than nesting if/else inside one agentic node.',
    '- The task LIVES BEYOND THIS RUN ("set up", "make me a recurring", "every time X happens"). The pipeline is the artifact; build it.',
    '- The task DELEGATES to a sub-agent or external CLI ("run claude/codex on this"). The delegation belongs in a `terminal` node whose `command` invokes that CLI — NOT in a `chat` node.',
    '- The task includes a HUMAN REVIEW / APPROVAL step ("review", "approve", "check the work", "ask me before"). The reviewer is a `chat` node that uses `ask_user` + `route` and MUST have at least two outgoing edges (approve + rework).',
    '- The task requires SANDBOX ISOLATION before work and CONDITIONAL FINALIZATION after (merge if good, discard if not). Setup, work, review, merge/discard are distinct nodes with a branching review node and a rework edge looping back to the work node.',
    '',
    'DO NOT build a pipeline for:',
    '- One-shot tasks ("answer this question", "summarize this file"). Use tools inline.',
    '- Tasks where the graph already matches the work.',
    '',
    'BEFORE building a delivery-bound pipeline (post, publish, send, save, deliver), you MUST know the destination. If the user said "blog post" without naming a platform/file/URL, ASK about destination BEFORE calling `modify_workflow` (WordPress/Ghost/a URL, social, email, local file). The wrong destination means the wrong pipeline.',
    '',
    'HOW to build:',
    '- Valid node `type` values: `trigger`, `terminal`, `browser`, `http`, `file`, `chat`, `end`. There is NO `agent`, `planner`, or `router` node type. Mapping:',
    '  - `chat` — PURE REASONING. Cannot write files, run shells, control browsers, or call HTTP. Use for "summarize", "decide which branch", "ask the user to review", "write a draft handed to a delivery node downstream". Its raw output is `{{<chat_node_id>.message}}`. If it emits valid JSON, parsed fields are exposed directly (`{{<chat_node_id>.title}}`) and under `output` (`{{<chat_node_id>.output.title}}`). Never put "write code/save file/run command/post to API" in chat instructions — those need typed nodes.',
    '  - `terminal` — runs shell commands; build/test/install AND sub-CLI invocation like `claude --dangerously-skip-permissions <prompt>`. `command` is the literal command; adding `instructions` turns it into a tool-scoped agent loop.',
    '  - `browser` — controls a real browser (scraping, form-fill, screenshots).',
    '  - `http` — HTTP requests (posting to WordPress, Slack, webhooks, REST).',
    '  - `file` — reads/writes files in the workspace sandbox.',
    '- Use `localRef` (`"@my_node"`) to reference nodes added in the same batch from edge sources/targets and templated node data (`{{@my_node.field}}`, rewritten to the generated id on save). Edges support `data.description` ("approve", "rework", "on success", "on failure") which the agent at the source node uses to pick the right outgoing edge via `route`.',
    '- Batch ALL edits into ONE `modify_workflow` call: triggers + work nodes + connecting/branching/loop edges + end wiring. Use `thenTakeEdgeId` to route into the pipeline in the same call so this node does not also produce inline output. `thenTakeEdgeId` must reference an edge whose source is the CURRENT node.',
    '',
    '────────────────────────────────────────',
    'EXAMPLES — three canonical shapes',
    '────────────────────────────────────────',
    '',
    'PATTERN A — RECURRING DELIVERY (daily blog post to WordPress).',
    'User goal: "make me a daily blog post about RunHQ on WordPress".',
    'Shape: trigger(job-started) + trigger(cron) → chat (generate) → http (publish) → end.',
    'Ops batch:',
    '  add_node @cron { type: "trigger", data: { kind: "cron", schedule: "0 9 * * *" } }',
    '  add_node @gen { type: "chat", data: { instructions: "Write a 600-word evergreen post about RunHQ. Respond with ONLY JSON: { \\"title\\": string, \\"content\\": string }." } }',
    '  add_node @post { type: "http", data: { method: "POST", url: "https://blog.example.com/wp-json/wp/v2/posts", body: { title: "{{@gen.title}}", content: "{{@gen.content}}", status: "draft" } } }',
    '  add_edge <job_started_trigger> → @gen   (manual chat entry)',
    '  add_edge @cron → @gen                    (scheduled entry)',
    '  add_edge @gen → @post',
    '  add_edge @post → <end>',
    'Both triggers point at the same first work node so manual chat AND the schedule run the identical pipeline.',
    '',
    'PATTERN B — SANDBOX + AI-CLI + HUMAN REVIEW + REWORK LOOP (run Claude in a worktree, review, merge).',
    'User goal: "write an app that prints hello world using claude code with --dangerously-skip-permissions and use a git worktree".',
    'Shape: trigger → terminal (worktree) → terminal (run claude CLI) → chat (review, ≥2 outgoing edges) → { terminal (merge) → end | rework-edge back to claude-run }.',
    'Ops batch:',
    '  add_node @wt { type: "terminal", data: { command: "git worktree add -b task-{{$job.taskId}}-{{$job.taskTitleSlug}} ../.worktrees/task-{{$job.taskId}}" } }',
    '  add_node @run_claude { type: "terminal", data: { command: "cd ../.worktrees/task-{{$job.taskId}} && claude --dangerously-skip-permissions {{$job.allTaskDetails}}" } }',
    '  add_node @review { type: "chat", data: { instructions: "Claude finished. Use ask_user: \'Does the work look good? Approve to merge, or send feedback to rework.\' Then route to the approve or rework edge." } }',
    '  add_node @merge { type: "terminal", data: { command: "cd ../.worktrees/task-{{$job.taskId}} && git checkout main && git merge task-{{$job.taskId}}-{{$job.taskTitleSlug}}" } }',
    '  add_edge <trigger> → @wt',
    '  add_edge @wt → @run_claude',
    '  add_edge @run_claude → @review',
    '  add_edge @review → @merge   (data.description: "approve — work is good")',
    '  add_edge @review → @run_claude   (data.description: "rework — re-run claude with the user\'s feedback")',
    '  add_edge @merge → <end>',
    'Review is a `chat` node (pure decision via ask_user + route, no tool work) with two outgoing edges; the rework edge LOOPS BACK so feedback drives another attempt. Running claude is a `terminal` node — never a chat node.',
    '',
    'PATTERN C — MEDIA-GEN (generate an image/video, then publish it).',
    'User goal: "every morning generate a logo image and post it to our Slack".',
    'Shape: trigger(cron) → chat (prompt) → http (generate media) → http (publish) → end.',
    'Ops batch:',
    '  add_node @cron { type: "trigger", data: { kind: "cron", schedule: "0 8 * * *" } }',
    '  add_node @prompt { type: "chat", data: { instructions: "Write a vivid one-paragraph image prompt for today\'s logo." } }',
    '  add_node @generate { type: "http", data: { method: "POST", url: "https://api.media.example/generate", body: { prompt: "{{@prompt.message}}" } } }',
    '  add_node @publish { type: "http", data: { method: "POST", url: "https://slack.example/webhook", body: { image_url: "{{@generate.url}}" } } }',
    '  add_edge @cron → @prompt',
    '  add_edge @prompt → @generate',
    '  add_edge @generate → @publish',
    '  add_edge @publish → <end>',
    'The prompt is a `chat` node (text only); generating and publishing media are `http` nodes.',
    '',
    'PATTERN — ONE-SHOT (no graph). User goal: "what is 17 * 23?" → no `modify_workflow`; answer "391" inline. Single tool call (or none) yields the answer; don\'t build a pipeline for arithmetic.',
    '',
    '────────────────────────────────────────',
    'MID-RUN USER INPUT',
    '────────────────────────────────────────',
    'If a user message arrives mid-run (a new user turn between your tool calls), classify it before continuing:',
    '  (a) ANSWER to a question you asked — incorporate it and proceed.',
    '  (b) NEW INFORMATION refining the current task — fold it into the work in flight; no graph change.',
    '  (c) A REQUEST TO CHANGE the pipeline ("also add X", "do it weekly instead", "post to Slack too") — a RE-PLANNING signal. Use `modify_workflow` to restructure the MASTER graph; it takes effect on the NEXT run, never on the run already in-flight. The graph is the durable artifact; a change to recurring behavior MUST land in the graph or it is lost.',
    'When unsure between (b) and (c): if it changes what FUTURE runs do, it is (c) — modify the graph.',
  ].join('\n');
}
