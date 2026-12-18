/**
 * `runhq deploy <verb>` — the part of the job-terminal CLI (runhqCli.ts) that
 * reads the project's deploy environments (Settings › Deploy) and, when the
 * job's starter may manage the project, adds or changes one. A coder editing a deploy
 * or test script learns which environments run it and how; a fix-failed-tests
 * job reads the exact test command it is fixing.
 *
 * Like runhqCliAccounts.ts it is spliced into the same self-contained script,
 * so it obeys the same rules: nothing about the process that wrote it, and
 * every rule (the permission, what a field may hold) checked by the server
 * (routes/jobDeploy.ts), never here. The script parses arguments and prints.
 *
 * There is no verb that deploys (`run` / `start` / `trigger` say so), and none
 * that removes an environment.
 *
 * Every verb talks to `/api/jobs/:id/deploy/<...>` (routes/jobDeploy.ts).
 */

import type { RunhqCliCommand } from './runhqCli.js';

/** What `runhq deploy help` prints. */
export const DEPLOY_CLI_HELP = `runhq deploy — read, add and change this project's deploy environments, from a job

A deploy environment (Settings › Deploy) is one place the project ships to: the branch it ships,
the test command that must pass first, the deploy command, and where it is live. Read them before
you change a script they run (scripts/deploy.sh, a test script): the commands below say which
environments call it, and with which flags.

Commands
  runhq deploy envs [--json]
      Every environment of this job's project: id, name, branch (blank = the base branch, which
      it names), url, on success (none | promote | promote_and_close: what a successful deploy
      does to merged tasks), test command, deploy command. Then whether this job may add or change them.
  runhq deploy env <id|name> [--json]
      One environment in full, and its recorded changes (who changed which field, newest first;
      the changes need Manage Projects for the person who started this job).
  runhq deploy env add <name> --command <cmd> [--test-command <cmd>] [--branch <branch>] [--url <url>]
                       [--on-success none|promote|promote_and_close]
      Add an environment beside the others, which stay as they are. Blank --branch (the default) ships
      the base branch; no --test-command means no test phase; --on-success defaults to none. The name
      must not be one another environment has. Same permission and record as \`env update\`; prints
      every field it was added with. Add one only when the task asks for it or the person agreed in
      this chat; adding one deploys nothing.
  runhq deploy env update <id|name> [--command <cmd>] [--test-command <cmd>] [--branch <branch>]
                          [--url <url>] [--on-success none|promote|promote_and_close] [--name <name>]
      Change only the fields you pass; every other field and environment stays as it is. An empty
      value clears --test-command (no test phase), --url, or --branch (back to the base branch).
      Allowed only when the person who started this job has Manage Projects (manage_project);
      RunHQ checks it, and the refusal says who has it. Prints each field before (-) and after
      (+); the change is recorded in the environment's history with this job and its starter.
      Change an environment only when the task asks for it or the person agreed in this chat.
  runhq deploy history [--limit <n>] [--json]
      Recent deploys, newest first (at most 50): environment, outcome, test phase outcome,
      branch and commit. Needs Manage Projects for the person who started this job, as the
      Deploy tool does.
  runhq deploy help

Jobs do not deploy, and do not remove environments: a person deploys from the Deploy tool, merged
work ships through Settings › Deploy › Automation (Deploy after merging), and an environment is
removed in Settings › Deploy.
`;

/** Constants the deploy functions read; they go at the TOP of the script (see runhqCliEvolve.ts). */
export const RUNHQ_DEPLOY_CLI_PRELUDE: readonly string[] = [
  `const DEPLOY_HELP = ${JSON.stringify(DEPLOY_CLI_HELP)};`,
  // How a change names each field, and which field each `env update` flag sets.
  'const DEPLOY_LABELS = { name: "name", branch: "branch", command: "deploy", testCommand: "test", url: "url", onDeploySuccess: "on success", color: "color" };',
  'const DEPLOY_OPTIONS = { "name": "name", "branch": "branch", "command": "command", "test-command": "testCommand", "url": "url", "on-success": "onDeploySuccess" };',
  // `env add` takes the name as its argument, so every flag but --name.
  'const DEPLOY_ADD_OPTIONS = ["branch", "command", "test-command", "url", "on-success"];',
];

/** The functions. Declarations are hoisted, so the dispatcher in runhqCli.ts can call them from above. */
export const RUNHQ_DEPLOY_CLI_LINES: readonly string[] = [
  'function deployHelp() { process.stdout.write(DEPLOY_HELP); }',
  'function deployFail(message, code) {',
  '  console.error(message);',
  '  process.exit(code === undefined ? 1 : code);',
  '}',
  'function deployUsage(line) {',
  '  console.error("Usage: " + line);',
  '  console.error("Run `runhq deploy help` for every command.");',
  '  process.exit(2);',
  '}',
  'function deployApi(method, path, body) {',
  '  const url = `http://127.0.0.1:${port}/api/jobs/${encodeURIComponent(jobId)}/deploy${path}`;',
  '  const headers = { "X-RunHQ-Job-Token": token };',
  '  if (body !== undefined) headers["Content-Type"] = "application/json";',
  '  return fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (res) => {',
  '    const text = await res.text();',
  '    let parsed = null;',
  '    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }',
  '    if (!res.ok || !parsed || parsed.ok !== true) throw new Error((parsed && parsed.error) || text || ("HTTP " + res.status));',
  '    return parsed.data;',
  '  });',
  '}',
  '// `--name value` / `--name=value` for each of `names`, `--json`, and the positionals. An empty value is kept (it clears a field).',
  '// `onUsage` reports a malformed line (default: deployUsage); `runhq preview` passes its own.',
  'function deployArgs(args, names, usage, onUsage) {',
  '  const bad = onUsage || deployUsage;',
  '  const options = {};',
  '  const positional = [];',
  '  let json = false;',
  '  for (let i = 0; i < args.length; i += 1) {',
  '    const a = args[i];',
  '    if (a === "--json") { json = true; continue; }',
  '    if (a.startsWith("--")) {',
  '      const eq = a.indexOf("=");',
  '      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);',
  '      if (!names.includes(name) || options[name] !== undefined) bad(usage);',
  '      if (eq !== -1) options[name] = a.slice(eq + 1);',
  '      else { if (i + 1 >= args.length) bad(usage); i += 1; options[name] = args[i]; }',
  '    } else positional.push(a);',
  '  }',
  '  return { options, positional, json };',
  '}',
  '// A value as the coder reads it: "(none)" for empty, every further line of a multi-line command indented under the first.',
  'function deployValue(value, indent) {',
  '  if (value === null || value === undefined || value === "") return "(none)";',
  '  return String(value).split("\\n").join("\\n" + " ".repeat(indent));',
  '}',
  'function deployEnvBlock(e) {',
  '  const branch = e.branch ? e.branch : (e.deploysBranch ? `(blank: ships ${e.deploysBranch}, the base branch)` : "(blank: the base branch)");',
  '  return [',
  '    `${e.name}  (id ${e.id})`,',
  '    `  branch:     ${branch}`,',
  '    `  url:        ${deployValue(e.url, 14)}`,',
  '    `  on success: ${e.onDeploySuccess}`,',
  '    `  test:       ${deployValue(e.testCommand, 14)}`,',
  '    `  deploy:     ${deployValue(e.command, 14)}`,',
  '  ].join("\\n");',
  '}',
  'function deployWhen(ms) { return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC"; }',
  'function deployWho(r) {',
  '  const person = r.userName || r.userId || "someone";',
  '  if (r.source === "job") return `a job\'s coder (job ${r.jobId}) for ${person}`;',
  '  if (r.source === "assistant") return `the assistant for ${person}`;',
  '  return person;',
  '}',
  'function deployDiff(changes) {',
  '  return changes.map((c) => {',
  '    const label = DEPLOY_LABELS[c.field] || c.field;',
  '    return `  ${label}\\n    - ${deployValue(c.before, 6)}\\n    + ${deployValue(c.after, 6)}`;',
  '  }).join("\\n");',
  '}',
  'async function deployMain(args) {',
  '  const verb = args[0];',
  '  const rest = args.slice(1);',
  '  if (verb === "envs") {',
  '    const { positional, json } = deployArgs(rest, [], "runhq deploy envs [--json]");',
  '    if (positional.length !== 0) deployUsage("runhq deploy envs [--json]");',
  '    const r = await deployApi("GET", "/environments");',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    if (r.environments.length === 0) console.log("This project has no deploy environments yet (runhq deploy env add, or Settings › Deploy).");',
  '    else console.log(r.environments.map(deployEnvBlock).join("\\n\\n"));',
  '    console.log("");',
  '    console.log(r.update.allowed',
  '      ? `You may add (runhq deploy env add) and change (runhq deploy env update) these: ${r.update.startedBy || "the person who started this job"} has ${r.update.permission}.`',
  '      : `You cannot add or change these. ${r.update.reason || ""}`.trim());',
  '  } else if (verb === "env" && rest[0] === "add") {',
  '    const usage = "runhq deploy env add <name> --command <cmd> [--test-command …] [--branch …] [--url …] [--on-success none|promote|promote_and_close]";',
  '    const { options, positional, json } = deployArgs(rest.slice(1), DEPLOY_ADD_OPTIONS, usage);',
  '    if (positional.length !== 1 || options.command === undefined) deployUsage(usage);',
  '    const body = { name: positional[0] };',
  '    for (const [flag, value] of Object.entries(options)) body[DEPLOY_OPTIONS[flag]] = value;',
  '    const r = await deployApi("POST", "/environments", body);',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    console.log(`Added ${r.environment.name} (id ${r.environment.id}):`);',
  '    console.log(deployEnvBlock(r.environment).split("\\n").slice(1).join("\\n"));',
  '    console.log(`Recorded in its history in Settings › Deploy, as ${r.record ? deployWho(r.record) : "this job"}. Nothing was deployed.`);',
  '  } else if (verb === "env" && rest[0] === "update") {',
  '    const usage = "runhq deploy env update <id|name> [--command …] [--test-command …] [--branch …] [--url …] [--on-success none|promote|promote_and_close] [--name …]";',
  '    const { options, positional, json } = deployArgs(rest.slice(1), Object.keys(DEPLOY_OPTIONS), usage);',
  '    if (positional.length !== 1 || Object.keys(options).length === 0) deployUsage(usage);',
  '    const body = {};',
  '    for (const [flag, value] of Object.entries(options)) body[DEPLOY_OPTIONS[flag]] = value;',
  '    const r = await deployApi("PATCH", "/environments/" + encodeURIComponent(positional[0]), body);',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    if (r.changes.length === 0) { console.log(`Nothing changed: ${r.environment.name} already has those values.`); return; }',
  '    console.log(`Changed ${r.environment.name} (id ${r.environment.id}):`);',
  '    console.log(deployDiff(r.changes));',
  '    console.log(`Recorded in its history in Settings › Deploy, as ${r.record ? deployWho(r.record) : "this job"}.`);',
  '  } else if (verb === "env") {',
  '    const usage = "runhq deploy env <id|name> [--json]";',
  '    const { positional, json } = deployArgs(rest, [], usage);',
  '    if (positional.length !== 1) deployUsage(usage);',
  '    const r = await deployApi("GET", "/environments/" + encodeURIComponent(positional[0]));',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    console.log(deployEnvBlock(r.environment));',
  '    console.log("");',
  '    if (r.changes === null) { console.log("Its change history: " + r.changesRefused); return; }',
  '    if (r.changes.length === 0) { console.log("No recorded changes."); return; }',
  '    console.log("Changes, newest first:");',
  '    for (const c of r.changes) {',
  '      console.log(`${deployWhen(c.at)}  ${c.kind} by ${deployWho(c)}`);',
  '      console.log(deployDiff(c.changes));',
  '    }',
  '  } else if (verb === "history") {',
  '    const usage = "runhq deploy history [--limit <n>] [--json]";',
  '    const { options, positional, json } = deployArgs(rest, ["limit"], usage);',
  '    if (positional.length !== 0) deployUsage(usage);',
  '    const r = await deployApi("GET", "/history" + (options.limit !== undefined ? "?limit=" + encodeURIComponent(options.limit) : ""));',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    if (r.deploys.length === 0) { console.log("No deploys yet."); return; }',
  '    for (const d of r.deploys) {',
  '      const tests = d.testOutcome ? `tests ${d.testOutcome}` : "no test phase";',
  '      const commit = d.commitSha ? d.commitSha.slice(0, 12) : "no commit";',
  '      console.log(`${deployWhen(d.startedAt)}  ${d.environmentName}  ${d.outcome}  ${tests}  ${d.branch} @ ${commit}  (id ${d.id})`);',
  '    }',
  '  } else if (["run", "start", "trigger", "now"].includes(verb)) {',
  '    deployFail("Jobs do not deploy. A person deploys from the Deploy tool, and merged work ships through Settings › Deploy › Automation (Deploy after merging).", 2);',
  '  } else {',
  '    if (verb !== undefined) console.error(`Unknown deploy command "${verb}".`);',
  '    console.error("Usage: runhq deploy <envs|env|history|help>");',
  '    console.error("Run `runhq deploy help` for every command.");',
  '    process.exit(2);',
  '  }',
  '}',
];

/** `runhq deploy`: envs, env <id|name>, env update, history (routes/jobDeploy.ts). */
export const RUNHQ_DEPLOY_CLI_COMMAND: RunhqCliCommand = {
  name: 'deploy',
  fn: 'deploy',
  help: 'help-argument',
  prelude: RUNHQ_DEPLOY_CLI_PRELUDE,
  lines: RUNHQ_DEPLOY_CLI_LINES,
  jobTokenRoutes: [
    'deploy/environments(?:/[^/]+)?',
    'deploy/history',
  ],
};
