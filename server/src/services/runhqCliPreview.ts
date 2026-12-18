/**
 * `runhq preview <verb>` — the part of the job-terminal CLI (runhqCli.ts) that
 * reads the project's Preview tabs (Settings › Tabs: the pages the Preview
 * shows, the dev-server terminals it keeps running) and, when the job's starter
 * may manage the project, adds one. The coder that built or moved the app knows
 * what it serves; this is how the Preview learns it.
 *
 * Spliced into the same self-contained script as runhqCliDeploy.ts (whose
 * `deployArgs` parser it shares), under the same rules: nothing about the process that wrote it, and every rule checked
 * by the server (routes/jobPreview.ts), never here.
 *
 * Every verb talks to `/api/jobs/:id/preview/tabs` (routes/jobPreview.ts).
 */

import type { RunhqCliCommand } from './runhqCli.js';

/** What `runhq preview help` prints. */
export const PREVIEW_CLI_HELP = `runhq preview — read and add this project's Preview tabs, from a job

The project's Preview (Settings › Tabs) shows pages (browser tabs) and keeps commands running
(terminal tabs, such as the dev server), in the project's folder. A person opening the Preview
starts its terminals and sees its pages, so it shows the app only when its tabs name what the
app really runs and serves.

Commands
  runhq preview tabs [--json]
      The project's Preview tabs: each page's URL and each terminal's command. Then whether this
      job may add one.
  runhq preview add [--url <url>] [--command <cmd>] [--name <terminal name>]
      Add a page (--url, a full http(s) URL such as http://localhost:5173) and/or a terminal that
      keeps --command running (the dev server, started in the project folder). The other tabs stay
      as they are; a tab already there (same URL, same command) is not added twice. Allowed only
      when the person who started this job has Manage Projects (manage_project); RunHQ checks it,
      and the refusal says who has it. Use the command and port the app really uses, and stop
      your own copy of the dev server first: the Preview's terminal starts its own.
  runhq preview help

Tabs are removed or changed in Settings › Tabs.
`;

/** Constants the preview functions read; they go at the TOP of the script (see runhqCliEvolve.ts). */
export const RUNHQ_PREVIEW_CLI_PRELUDE: readonly string[] = [
  `const PREVIEW_HELP = ${JSON.stringify(PREVIEW_CLI_HELP)};`,
];

/** The functions. Declarations are hoisted, so the dispatcher in runhqCli.ts can call them from above. */
export const RUNHQ_PREVIEW_CLI_LINES: readonly string[] = [
  'function previewHelp() { process.stdout.write(PREVIEW_HELP); }',
  'function previewFail(message, code) {',
  '  console.error(message);',
  '  process.exit(code === undefined ? 1 : code);',
  '}',
  'function previewUsage(line) {',
  '  console.error("Usage: " + line);',
  '  console.error("Run `runhq preview help` for every command.");',
  '  process.exit(2);',
  '}',
  'function previewApi(method, body) {',
  '  const url = `http://127.0.0.1:${port}/api/jobs/${encodeURIComponent(jobId)}/preview/tabs`;',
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
  'function previewTabLine(t) {',
  '  return t.type === "browser" ? `page      ${t.url}` : `terminal  ${t.name ? t.name + ": " : ""}${t.command}`;',
  '}',
  'async function previewMain(args) {',
  '  const verb = args[0];',
  '  const rest = args.slice(1);',
  '  if (verb === "tabs") {',
  '    const { positional, json } = deployArgs(rest, [], "runhq preview tabs [--json]", previewUsage);',
  '    if (positional.length !== 0) previewUsage("runhq preview tabs [--json]");',
  '    const r = await previewApi("GET");',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    if (r.tabs.length === 0) console.log("This project has no Preview tabs yet (runhq preview add, or Settings › Tabs).");',
  '    else console.log(r.tabs.map(previewTabLine).join("\\n"));',
  '    console.log("");',
  '    console.log(r.update.allowed',
  '      ? `You may add tabs (runhq preview add): ${r.update.startedBy || "the person who started this job"} has ${r.update.permission}.`',
  '      : `You cannot add tabs. ${r.update.reason || ""}`.trim());',
  '  } else if (verb === "add") {',
  '    const usage = "runhq preview add [--url <url>] [--command <cmd>] [--name <terminal name>]";',
  '    const { options, positional, json } = deployArgs(rest, ["url", "command", "name"], usage, previewUsage);',
  '    if (positional.length !== 0 || (options.url === undefined && options.command === undefined)) previewUsage(usage);',
  '    const r = await previewApi("POST", options);',
  '    if (json) { console.log(JSON.stringify(r, null, 2)); return; }',
  '    if (r.added.length === 0) console.log("Nothing added: the Preview already has those tabs.");',
  '    else console.log("Added to the Preview:\\n" + r.added.map((t) => "  " + previewTabLine(t)).join("\\n"));',
  '    console.log("The Preview tabs now:\\n" + r.tabs.map((t) => "  " + previewTabLine(t)).join("\\n"));',
  '  } else {',
  '    if (verb !== undefined) console.error(`Unknown preview command "${verb}".`);',
  '    console.error("Usage: runhq preview <tabs|add|help>");',
  '    console.error("Run `runhq preview help` for every command.");',
  '    process.exit(2);',
  '  }',
  '}',
];

/** `runhq preview`: tabs, add (routes/jobPreview.ts). */
export const RUNHQ_PREVIEW_CLI_COMMAND: RunhqCliCommand = {
  name: 'preview',
  fn: 'preview',
  help: 'help-argument',
  prelude: RUNHQ_PREVIEW_CLI_PRELUDE,
  lines: RUNHQ_PREVIEW_CLI_LINES,
  jobTokenRoutes: [
    'preview/tabs',
  ],
};
